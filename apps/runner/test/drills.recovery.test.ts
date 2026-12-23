// FIXTURE: the other drill points (T19, T23), each a real controller process killed and resumed.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ReportRecord } from "@encore/contracts";
import { afterAll, describe, expect, it } from "vitest";
import type { DrillResult } from "../src/drill.ts";
import { readFixturePrs } from "../src/fixtures/fixture-pr.ts";
import { cli, environment, executions, readJson, readStore } from "./helpers/recovery.ts";

const root = mkdtempSync(join(tmpdir(), "encore-drills-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Run one drill to a pass and return its drill.json, after the checks every drill shares. */
async function drill(point: string): Promise<{ runDir: string; result: DrillResult }> {
  const env = environment(root);
  const out = await cli(["drill", "--kill-after", point, "--lab", "fixture", "--seed", "7"], env);
  expect(out.code, `${out.stdout}\n${out.stderr}`).toBe(0);
  const runDir = join(root, /^run (run_\S+)$/m.exec(out.stdout)?.[1] ?? "");
  const result = readJson<DrillResult>(join(runDir, "drill.json"));
  expect(result.assertions.filter((a) => !a.pass)).toEqual([]);
  expect(result.assertions.map((a) => a.name)).toContain("no-editor-left");
  expect(result.killAfter).toBe(point);
  expect(result.before.counters).toBeDefined();
  expect(result.after.counters["resumes"]).toBe(1);

  readStore(runDir, (store) => {
    expect(store.runs.get()?.status).toBe("completed");
    const cases = store.cases.list();
    expect(cases).toHaveLength(4);
    for (const c of cases) {
      const ran = executions(runDir, c.caseId);
      expect(new Set(ran).size, `${c.caseId}: ${ran.join(" ")}`).toBe(ran.length);
    }
  });
  return { runDir, result };
}

describe("recovery drills", () => {
  it("checkpoint: ignores or replaces the generation file that was never committed", async () => {
    const { runDir, result } = await drill("checkpoint");
    expect(result.before.orphanedCheckpoints).toHaveLength(1);
    expect(result.before.cases.some((c) => c.phase !== "planned")).toBe(true);

    const db = new DatabaseSync(join(runDir, "state.sqlite"), { readOnly: true });
    try {
      for (const file of readdirSync(join(runDir, "checkpoints"))) {
        const generation = Number(/^gen-(\d+)\.json$/.exec(file)?.[1]);
        const row = db.prepare("SELECT json FROM checkpoints WHERE generation=?").get(generation);
        expect(row?.["json"], file).toBe(readFileSync(join(runDir, "checkpoints", file), "utf8"));
      }
    } finally {
      db.close();
    }
  });

  it("repair-complete: reconciles the repair from candidate.json and does not run it again", async () => {
    const { runDir, result } = await drill("repair-complete");
    const { candidateId } = result.barrier as { candidateId: string };
    const calls = readFileSync(join(runDir, "repairs", candidateId, "calls.jsonl"), "utf8")
      .trim()
      .split("\n");
    expect(calls.map((line) => JSON.parse(line) as unknown)).toEqual([{ attempt: 1, pid: result.killedPid }]);

    readStore(runDir, (store) => {
      const candidate = store.candidates.get(candidateId);
      const verification = candidate?.verification ?? [];
      expect(verification.length).toBeGreaterThanOrEqual(2);
      expect(verification.every((v) => v.attempt === 1 && v.verdict === "pass")).toBe(true);
      expect(candidate?.state).toBe("quality_pending");
      const reconciled = store.events
        .after(0, 100_000)
        .filter((e) => e.action === "op.reused" && e.candidateId === candidateId && e.detail["operation"] === "repair.request");
      expect(reconciled.map((e) => e.detail["how"])).toEqual(["reconciled"]);
    });
  });

  it("report: writes the report again, with the totals a fresh regeneration gives (T23)", async () => {
    const { runDir, result } = await drill("report");
    expect(result.before.status).toBe("completed");
    for (const format of ["json", "md", "html"]) expect(existsSync(join(runDir, `report.${format}`))).toBe(true);
    const written = readJson<ReportRecord>(join(runDir, "report.json"));
    const markdown = readFileSync(join(runDir, "report.md"), "utf8");
    expect(written.totals.resumes).toBe(1);
    expect(written.partial).toBe(false);

    const runId = written.runId;
    const regenerated = await cli(["report", "--run", runId, "--formats", "json,md"], environment(root));
    expect(regenerated.code, regenerated.stderr).toBe(0);
    expect(readJson<ReportRecord>(join(runDir, "report.json")).totals).toEqual(written.totals);
    expect(readFileSync(join(runDir, "report.md"), "utf8")).toBe(markdown);
    expect(markdown).toContain(JSON.stringify(written.totals, null, 2));
  });

  it("pr-create: finds the pull request by its head branch and does not open another (T19)", async () => {
    const { runDir, result } = await drill("pr-create");
    const { candidateId, url } = result.barrier as { candidateId: string; url: string };
    const branch = readStore(runDir, (store) => store.candidates.get(candidateId)?.branch ?? "");
    expect(result.before.pullRequests).toEqual([branch]);

    const prs = readFixturePrs(runDir);
    expect(prs.filter((p) => p.branch === branch).map((p) => p.url)).toEqual([url]);
    expect(new Set(prs.map((p) => p.branch)).size).toBe(prs.length);
    readStore(runDir, (store) => {
      expect(store.candidates.get(candidateId)?.prUrl).toBe(url);
      expect(prs).toHaveLength(store.candidates.list().filter((c) => c.prUrl !== null).length);
      const reconciled = store.events
        .after(0, 100_000)
        .filter((e) => e.action === "op.reused" && e.candidateId === candidateId && e.detail["operation"] === "pr.create");
      expect(reconciled.map((e) => e.detail["how"])).toEqual(["reconciled"]);
    });
  });

  it("refuses the fixture pull-request client outside the fixture lab", async () => {
    const out = await cli(["run", "--lab", "real"], environment(join(root, "refused"), { ENCORE_FIXTURE_PR: "1" }));
    expect(out.code, out.stderr).toBe(2);
    expect(existsSync(join(root, "refused"))).toBe(false);
  });
});
