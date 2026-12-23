// D-035: an editor whose controller was killed must not work in the worktree of the next try. Stub editor, never the real Tirion.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RepairRequest } from "@encore/contracts";
import { runningEditors } from "../src/leftover-editor.ts";
import { runRepair } from "../src/repair.ts";
import { FAKE_TIRION, makeFixtureRepo } from "./helpers.ts";
import type { FixtureRepo } from "./helpers.ts";

vi.setConfig({ testTimeout: 40_000 });

const CONTROLLER = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "repair-controller.ts");
let repo: FixtureRepo;
let pidFile: string;
let started: ChildProcess[] = [];

beforeEach(() => {
  repo = makeFixtureRepo();
  pidFile = path.join(repo.runDir, "editor-pids");
  started = [];
});

const editorPids = (): number[] =>
  fs.existsSync(pidFile) ? fs.readFileSync(pidFile, "utf8").trim().split("\n").filter(Boolean).map(Number) : [];
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

afterEach(() => {
  for (const pid of [...editorPids(), ...started.map((p) => p.pid ?? 0)]) if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL");
  repo.cleanup();
});

const request = (): RepairRequest => ({
  runId: "run_test0001",
  findingId: "fnd_test0001",
  candidateId: "cand_test0001",
  attempt: 1,
  baseSha: repo.baseSha,
  repoRoot: repo.sourceDir,
  sandboxRoot: repo.sandboxRoot,
  editablePaths: ["src/worker.ts", "test/regression"],
  protectedPaths: ["src/lab-hooks.ts"],
  evidencePacket: "{}",
  timeoutS: 30,
});
const attemptDir = () => path.join(repo.runDir, "repairs", "cand_test0001", "attempts", "a1");
const recordFile = () => path.join(attemptDir(), "editor.json");
const worktreeSrc = () => path.join(repo.sandboxRoot, "cand_test0001-a1", "examples", "shop", "src");

/** Start a controller, wait until its editor and the helper of the editor write to the worktree, then signal the controller. */
async function interrupt(signal: NodeJS.Signals, env: NodeJS.ProcessEnv = {}): Promise<number[]> {
  const child = spawn(process.execPath, [CONTROLLER, JSON.stringify({ req: request(), runDir: repo.runDir, tirionBin: FAKE_TIRION })], {
    stdio: "ignore",
    env: { ...process.env, FAKE_TIRION_MODE: "linger", FAKE_TIRION_PIDS: pidFile, ...env },
  });
  started.push(child);
  const exited = new Promise((resolve) => child.once("exit", (_, s) => resolve(s)));
  await expect
    .poll(() => ["orphan-editor.ts", "orphan-helper.ts"].every((f) => fs.existsSync(path.join(worktreeSrc(), f))), { timeout: 15_000 })
    .toBe(true);
  child.kill(signal);
  expect(await exited).toBe(signal);
  return editorPids();
}

/** The next try of the same attempt, with an editor that works. */
async function retry() {
  const log = path.join(repo.runDir, "second-editor.json");
  const out = await runRepair(request(), {
    runDir: repo.runDir,
    tirionBin: FAKE_TIRION,
    env: { ...process.env, FAKE_TIRION_MODE: "good", FAKE_TIRION_LOG: log },
    runRegressionTest: async (dir) => ({
      passed: fs.readFileSync(path.join(dir, "src", "worker.ts"), "utf8").includes("idempotency-fix-marker"),
      failureKind: "assertion",
      output: "",
    }),
  });
  return { out, secondStarted: fs.existsSync(log) };
}

async function expectRepaired(): Promise<void> {
  const { out, secondStarted } = await retry();
  expect(secondStarted).toBe(true);
  expect(out.candidate.state, out.candidate.transitions.at(-1)?.reason).toBe("replaying");
  await new Promise((r) => setTimeout(r, 200));
  expect(fs.readdirSync(worktreeSrc()).sort()).toEqual(["lab-hooks.ts", "worker.ts"]);
  expect(fs.existsSync(recordFile())).toBe(false);
}

describe("an editor that outlived its controller (D-035)", () => {
  it.each([
    ["an ordinary editor", {}],
    ["an editor that ignores SIGTERM", { FAKE_TIRION_IGNORE_TERM: "1" }],
  ])("is stopped with its helpers before the attempt is tried again: %s", async (_, env) => {
    const pids = await interrupt("SIGKILL", env);
    expect(pids).toHaveLength(2);
    expect(pids.every(alive)).toBe(true);
    // What the recovery drill checks at its end.
    expect(pids).toEqual(expect.arrayContaining(await runningEditors(repo.runDir)));
    expect(await runningEditors(repo.runDir)).not.toEqual([]);
    const { out } = await retry();
    expect(await runningEditors(repo.runDir)).toEqual([]);
    expect(pids.filter(alive)).toEqual([]);
    expect(out.candidate.state, out.candidate.transitions.at(-1)?.reason).toBe("replaying");
    expect(fs.readdirSync(worktreeSrc()).sort()).toEqual(["lab-hooks.ts", "worker.ts"]);
    expect(fs.existsSync(recordFile())).toBe(false);
  });

  it("is found by its command line when the controller died before it wrote the record", async () => {
    const pids = await interrupt("SIGKILL");
    fs.rmSync(recordFile(), { force: true });
    await expectRepaired();
    expect(pids.filter(alive)).toEqual([]);
  });

  it.each(["SIGTERM", "SIGINT", "SIGHUP"] as const)("does not outlive a controller that is stopped with %s", async (signal) => {
    const pids = await interrupt(signal, { FAKE_TIRION_CHILD: "same-group" });
    await expect.poll(() => pids.filter(alive), { timeout: 3000 }).toEqual([]);
  });

  it("blocks the attempt when its leader is gone but its process group is not", async () => {
    const pids = await interrupt("SIGKILL", { FAKE_TIRION_CHILD: "same-group" });
    const leader = (JSON.parse(fs.readFileSync(recordFile(), "utf8")) as { pid: number }).pid;
    process.kill(leader, "SIGKILL");
    const { out, secondStarted } = await retry();
    expect(secondStarted).toBe(false);
    expect(out).toMatchObject({ worktree: null, retryable: false, candidate: { state: "needs_human", candidateSha: null } });
    expect(out.candidate.transitions.at(-1)?.reason).toContain("earlier editor");
    expect(pids.filter(alive)).toEqual(pids.filter((p) => p !== leader));
  });

  describe("never kills another process", () => {
    const other = async (startedAt: (now: number) => number): Promise<number> => {
      const now = Date.now();
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 40_000)"], { stdio: "ignore", detached: true });
      started.push(child);
      const pid = child.pid ?? 0;
      fs.mkdirSync(attemptDir(), { recursive: true });
      const at = startedAt(now);
      fs.writeFileSync(recordFile(), JSON.stringify({ pid, spawnedFrom: at, spawnedTo: at + 100, attempt: 1 }));
      return pid;
    };

    it("a reused pid: another start time means that the editor is gone", async () => {
      const pid = await other((now) => now - 60_000);
      await expectRepaired();
      expect(alive(pid)).toBe(true);
    });

    it("the same pid and start time with another command: not confirmed, so no second editor", async () => {
      const pid = await other((now) => now);
      const { out, secondStarted } = await retry();
      expect(secondStarted).toBe(false);
      expect(out.candidate.state).toBe("needs_human");
      expect(alive(pid)).toBe(true);
    });

    it("an unreadable record: not confirmed, so no second editor", async () => {
      fs.mkdirSync(attemptDir(), { recursive: true });
      fs.writeFileSync(recordFile(), "{torn");
      const { out, secondStarted } = await retry();
      expect(secondStarted).toBe(false);
      expect(out.candidate.state).toBe("needs_human");
    });
  });
});
