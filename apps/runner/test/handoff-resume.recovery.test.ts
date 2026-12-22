import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openRunStore } from "@encore/state";
import { afterAll, describe, expect, it } from "vitest";
import { workflowFingerprint } from "../src/workflows.ts";

const CHILD = fileURLToPath(new URL("./helpers/handoff-child.ts", import.meta.url));

interface ChildResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function runChild(args: string[]): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CHILD, ...args], { stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

const root = mkdtempSync(join(tmpdir(), "encore-handoff-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("resume of a persisted Omega handoff after a hard stop", () => {
  it("finishes the run from the Scout checkpoint without asking the model again", async () => {
    const runsRoot = join(root, "runs");
    const callsFile = join(root, "calls.log");
    const calls = (): string[] => readFileSync(callsFile, "utf8").trim().split("\n");

    const crashed = await runChild(["crash", runsRoot, callsFile]);
    expect(crashed.signal, crashed.stderr).toBe("SIGKILL");
    const runId = crashed.stdout.trim();
    expect(runId).toMatch(/^run_/);
    const runDir = join(runsRoot, runId);

    const before = openRunStore(runDir, { readOnly: true });
    let caseId: string;
    try {
      const [unit, ...others] = before.workflows.list();
      expect(others).toHaveLength(0);
      expect(unit?.status).toBe("running");
      const key = unit?.workflowKey ?? "";
      expect(key).toMatch(/^scout:case_/);
      caseId = key.slice("scout:".length);

      const saved = before.checkpoints.list().at(-1);
      expect(saved?.workflowKey).toBe(key);
      expect(saved?.step).toMatch(/:scout$/);
      expect(saved?.digest).toMatch(/^sha256:/);
      // loadLatest verifies the digest and refuses a checkpoint with another workflow fingerprint.
      expect(before.checkpoints.loadLatest(key, workflowFingerprint("scout"))?.generation).toBe(saved?.generation);

      expect(before.cases.list()).toHaveLength(0);
      expect(calls()).toEqual(["crash scout 0"]);
    } finally {
      before.close();
    }

    const resumed = await runChild(["resume", runsRoot, callsFile, runId]);
    expect(resumed.signal, resumed.stderr).toBeNull();
    expect(resumed.code, resumed.stderr).toBe(0);

    const after = openRunStore(runDir, { readOnly: true });
    try {
      const run = after.runs.get();
      expect(run?.status).toBe("completed");
      expect(run?.omegaRunIds.length).toBeGreaterThan(0);
      expect(after.counters.get()["resumes"]).toBe(1);

      // One Scout call per case: the persisted answer for ordinal 0 was not requested again.
      const cases = after.cases.list();
      expect(cases).toHaveLength(3);
      expect(calls().filter((l) => l.includes(" scout "))).toEqual(["crash scout 0", "resume scout 1", "resume scout 2"]);
      expect(cases.filter((c) => c.caseId === caseId)).toHaveLength(1);

      const events = after.events.after(0, 100_000);
      expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
      const plans = events.filter((e) => e.action === "plan.proposed" && e.caseId === caseId);
      expect(plans).toHaveLength(1);
      expect(plans[0]?.detail["decidedBy"]).toBe("model");
      const actions = events.map((e) => e.action);
      const crashedAt = actions.indexOf("runner.crashed");
      expect(crashedAt).toBeGreaterThanOrEqual(0);
      expect(actions.indexOf("runner.resumed")).toBeGreaterThan(crashedAt);
    } finally {
      after.close();
    }
  });
});
