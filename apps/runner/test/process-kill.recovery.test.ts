// FIXTURE: T13, the main drill. A real controller process is killed mid-case and resumed.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { TERMINAL_CASE_STATES, operationKey } from "@encore/contracts";
import type { ReportRecord } from "@encore/contracts";
import { afterAll, describe, expect, it } from "vitest";
import { checkDrillIdentity } from "../src/drill.ts";
import type { DrillIdentity, DrillResult } from "../src/drill.ts";
import { cli, environment, executions, readJson, readStore } from "./helpers/recovery.ts";

const root = mkdtempSync(join(tmpdir(), "encore-kill-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("process kill drill", () => {
  it("kills the controller with a case active and resumes without repeating completed work", async () => {
    const result = await cli(["drill", "--kill-after", "case-active", "--lab", "fixture", "--seed", "7"], environment(root));
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    const runId = /^run (run_\S+)$/m.exec(result.stdout)?.[1] ?? "";
    const runDir = join(root, runId);

    const drill = readJson<DrillResult>(join(runDir, "drill.json"));
    expect(drill.assertions.filter((a) => !a.pass)).toEqual([]);
    expect(drill.passed).toBe(true);
    expect(drill.before.counters["resumes"] ?? 0).toBe(0);
    expect(drill.after.counters["resumes"]).toBe(1);

    // Everything below is read from the run itself, not from the drill's assertions.
    const barrier = drill.barrier as { pid: number; caseId: string; completedCase: string };
    expect(barrier.pid).toBe(drill.killedPid);
    const done = executions(runDir, barrier.completedCase);
    expect(done.length).toBeGreaterThan(0);
    expect(done).toHaveLength(drill.before.executions[barrier.completedCase]?.lines ?? -1);
    expect(new Set(done).size).toBe(done.length);
    const interrupted = executions(runDir, barrier.caseId);
    expect(new Set(interrupted).size).toBe(interrupted.length);
    expect(interrupted).toContain("exercise:baseline:1");

    readStore(runDir, (store) => {
      const run = store.runs.get();
      expect(run?.status).toBe("completed");
      const key = operationKey({
        runId,
        scenario: barrier.caseId,
        sourceSha: run?.baseSha ?? "",
        phase: "exercising",
        operation: "lab.runCase.exercise",
        attempt: 1,
      });
      expect(store.journal.get(key)).toMatchObject({ status: "completed", beginCount: 2 });

      const cases = store.snapshot().cases;
      expect(cases).toHaveLength(4);
      expect(new Set(cases.map((c) => c.caseId)).size).toBe(4);
      for (const c of cases) expect(TERMINAL_CASE_STATES, c.caseId).toContain(c.phase);

      const report = readJson<ReportRecord>(join(runDir, "report.json"));
      expect(report.totals.casesPlanned).toBe(4);
      expect(report.totals.resumes).toBe(1);
      const markdown = readFileSync(join(runDir, "report.md"), "utf8");
      for (const c of cases) expect(markdown.split(c.caseId).length - 1, c.caseId).toBe(1);

      expect(store.counters.get()["resumes"]).toBe(1);
      const events = store.events.after(0, 100_000);
      expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
      const crashed = events.findIndex((e) => e.action === "runner.crashed");
      expect(crashed).toBeGreaterThanOrEqual(0);
      expect(events.findIndex((e) => e.action === "runner.resumed")).toBeGreaterThan(crashed);
    });
  });
});

describe("drill identity check", () => {
  const identity: DrillIdentity = {
    runId: "run_x",
    point: "case-active",
    childPid: 4242,
    host: hostname(),
    barrier: { pid: 4242, point: "case-active", runId: "run_x" },
    lease: { owner: "controller:4242:abcd", pid: 4242, host: hostname(), generation: 1, heartbeatAt: 0, expiresAt: 1 },
  };
  const lease = identity.lease as NonNullable<DrillIdentity["lease"]>;

  it("accepts a barrier and lease that name the child", () => {
    expect(checkDrillIdentity(identity)).toBeNull();
  });

  it.each<[string, Partial<DrillIdentity>]>([
    ["a barrier pid other than the child's", { barrier: { pid: 1, point: "case-active", runId: "run_x" } }],
    ["a barrier without a pid", { barrier: { point: "case-active", runId: "run_x" } }],
    ["a barrier of another run", { barrier: { pid: 4242, point: "case-active", runId: "run_y" } }],
    ["a child without a pid", { childPid: undefined }],
    ["no lease", { lease: null }],
    ["a lease held by another pid", { lease: { ...lease, pid: 1 } }],
    ["a lease on another host", { lease: { ...lease, host: "elsewhere" } }],
    ["a lease with another owner", { lease: { ...lease, owner: "replay:4242:abcd" } }],
  ])("refuses to kill on %s", (_name, change) => {
    expect(checkDrillIdentity({ ...identity, ...change })).toEqual(expect.any(String));
  });
});
