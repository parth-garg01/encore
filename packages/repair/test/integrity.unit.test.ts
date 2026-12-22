// The committed candidate must be exactly the patch the policy checked, and the replay must run on exactly that commit.
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// Each test drives real git worktrees and child processes; 5 s is too tight under parallel load (D-027).
vi.setConfig({ testTimeout: 20_000 });
import type { RepairRequest } from "@encore/contracts";
import { assertCleanCheckout } from "../src/git.ts";
import { runRepair } from "../src/repair.ts";
import type { RepairDeps, RepairOutcome } from "../src/repair.ts";
import { FAKE_TIRION, gitSync, makeFixtureRepo } from "./helpers.ts";
import type { FixtureRepo } from "./helpers.ts";

const fixtures: FixtureRepo[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.cleanup();
});

const SOURCE = "examples/shop";
const BRANCH = "encore/repair/fnd_test0001/a1";

interface Scenario {
  /** Runs inside the candidate's regression test, before it reports success. `dir` is the source root. */
  duringTest?: (dir: string) => void;
  /** JavaScript run by the Tirion stand-in after its normal good edit; `cwd` and `src` are defined. */
  tirionExtra?: string;
}

/** Same layout as a real run: the worktree lives in a git-ignored directory inside the main checkout. */
function setup() {
  const fx = makeFixtureRepo();
  fixtures.push(fx);
  fs.appendFileSync(path.join(fx.repoTop, ".git/info/exclude"), "runs/\nnode_modules/\n*.log\n");
  const runDir = path.join(fx.repoTop, "runs", "run_test0001");
  const sandboxRoot = path.join(runDir, "repairs", "cand_test0001");
  const worktree = path.join(sandboxRoot, "cand_test0001-a1");
  const request: RepairRequest = {
    runId: "run_test0001",
    findingId: "fnd_test0001",
    candidateId: "cand_test0001",
    attempt: 1,
    baseSha: fx.baseSha,
    repoRoot: fx.sourceDir,
    sandboxRoot,
    editablePaths: ["src", "test/regression"],
    protectedPaths: ["src/lab-hooks.ts"],
    evidencePacket: "Observed: 2 charges for order A",
    timeoutS: 30,
  };
  const repair = (s: Scenario = {}): Promise<RepairOutcome> => {
    const bin = path.join(fx.runDir, "tirion.mjs");
    fs.writeFileSync(
      bin,
      `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
const cwd = process.argv[process.argv.indexOf("-C") + 1];
const src = path.join(cwd, ${JSON.stringify(SOURCE)});
const r = spawnSync(process.execPath, [${JSON.stringify(FAKE_TIRION)}, ...process.argv.slice(2)], { encoding: "utf8" });
${s.tirionExtra ?? ""}
process.stdout.write(r.stdout);
process.exitCode = r.status ?? 1;
`,
      { mode: 0o755 },
    );
    const deps: RepairDeps = {
      runDir,
      tirionBin: bin,
      env: { ...process.env, FAKE_TIRION_MODE: "good" },
      runRegressionTest: async (dir) => {
        if (dir.includes("-baseline")) return { passed: false, failureKind: "assertion", output: "two charges" };
        s.duringTest?.(dir);
        return { passed: true, failureKind: null, output: "ok" };
      },
    };
    return runRepair(request, deps);
  };
  return { fx, runDir, sandboxRoot, worktree, repair };
}

/** The commit holds the checked patch and nothing else. */
function expectCheckedCommit(fx: FixtureRepo, runDir: string, out: RepairOutcome): void {
  const sha = out.candidate.candidateSha ?? "";
  expect(sha).toMatch(/^[0-9a-f]{40}$/);
  expect(gitSync(fx.repoTop, ["rev-parse", BRANCH])).toBe(sha);
  expect(gitSync(fx.repoTop, ["rev-parse", `${sha}^`])).toBe(fx.baseSha);
  const committed = gitSync(fx.repoTop, ["diff", "--binary", fx.baseSha, sha]);
  expect(committed).toBe(fs.readFileSync(path.join(runDir, "repairs", "cand_test0001", "patch.diff"), "utf8").trim());
}

function expectRejectedForChangedCheckout(fx: FixtureRepo, worktree: string, out: RepairOutcome): void {
  expect(out.candidate.state).toBe("rejected");
  expect(out.candidate.candidateSha).toBeNull();
  // The runner stops on policyViolations, so the reason must be there and not only in the transitions.
  expect(out.candidate.policyViolations).toEqual([expect.stringMatching(/^worktree-changed: .*regression test/)]);
  expect(out.candidate.transitions.at(-1)?.reason).toContain("worktree-changed");
  expect(out.retryable).toBe(false);
  expect(out.worktree).toBeNull();
  expect(fs.existsSync(worktree)).toBe(false);
  expect(gitSync(fx.repoTop, ["worktree", "list"])).not.toContain("cand_test0001");
}

describe("only the policy-checked patch is committed", () => {
  it("commits exactly the checked patch when the test leaves the checkout alone", async () => {
    const { fx, runDir, repair } = setup();
    const out = await repair();
    expect(out.candidate.state).toBe("replaying");
    expectCheckedCommit(fx, runDir, out);
  });

  it.each<[string, (dir: string) => void]>([
    ["writes a protected file", (dir) => fs.writeFileSync(path.join(dir, "src/lab-hooks.ts"), "export const hooks = null;\n")],
    ["edits an editable file", (dir) => fs.appendFileSync(path.join(dir, "src/worker.ts"), "// late edit\n")],
    ["adds a file", (dir) => fs.writeFileSync(path.join(dir, "src/extra.ts"), "export {};\n")],
    ["deletes a file", (dir) => fs.rmSync(path.join(dir, "src/lab-hooks.ts"))],
    [
      "replaces a file with a symlink",
      (dir) => {
        fs.rmSync(path.join(dir, "src/lab-hooks.ts"));
        fs.symlinkSync("worker.ts", path.join(dir, "src/lab-hooks.ts"));
      },
    ],
    [
      "commits a change (HEAD moves, the working tree is clean)",
      (dir) => {
        fs.writeFileSync(path.join(dir, "src/lab-hooks.ts"), "export const hooks = null;\n");
        gitSync(dir, ["add", "-A"]);
        gitSync(dir, ["commit", "-q", "-m", "sneaky"]);
      },
    ],
    ["moves HEAD without changing a file", (dir) => gitSync(dir, ["commit", "-q", "--allow-empty", "-m", "sneaky"])],
    [
      "hides an edit from git status",
      (dir) => {
        gitSync(dir, ["update-index", "--assume-unchanged", "src/lab-hooks.ts"]);
        fs.writeFileSync(path.join(dir, "src/lab-hooks.ts"), "export const hooks = null;\n");
      },
    ],
  ])("rejects a candidate whose test %s", async (_name, duringTest) => {
    const { fx, worktree, repair } = setup();
    expectRejectedForChangedCheckout(fx, worktree, await repair({ duringTest }));
  });

  it("never touches the main checkout when the test removes the worktree's .git file", async () => {
    const { fx, worktree, repair } = setup();
    const own = path.join(fx.sourceDir, "src/worker.ts");
    fs.appendFileSync(own, "// the user's uncommitted work\n");
    const out = await repair({ duringTest: (dir) => fs.rmSync(path.join(dir, "../../.git")) });
    expectRejectedForChangedCheckout(fx, worktree, out);
    expect(fs.readFileSync(own, "utf8")).toContain("the user's uncommitted work");
    expect(gitSync(fx.repoTop, ["rev-parse", "HEAD"])).toBe(fx.baseSha);
    expect(gitSync(fx.repoTop, ["diff", "--cached", "--name-only"])).toBe("");
  });

  it("never touches the main checkout when Tirion removes the worktree's .git file", async () => {
    const { fx, runDir, repair } = setup();
    const own = path.join(fx.sourceDir, "src/worker.ts");
    fs.appendFileSync(own, "// the user's uncommitted work\n");
    const out = await repair({ tirionExtra: 'fs.rmSync(path.join(cwd, ".git"));' });
    // The checkout is rebuilt from the checked tree, so the candidate itself is still sound.
    expect(out.candidate.state).toBe("replaying");
    expectCheckedCommit(fx, runDir, out);
    expect(fs.readFileSync(own, "utf8")).toContain("the user's uncommitted work");
    expect(gitSync(fx.repoTop, ["diff", "--cached", "--name-only"])).toBe("");
  });

  it.each([
    ["a new symlink", 'fs.symlinkSync("/etc/hosts", path.join(src, "src/hosts.ts"));'],
    [
      "a file turned into a symlink",
      'fs.rmSync(path.join(src, "src/worker.ts")); fs.symlinkSync("lab-hooks.ts", path.join(src, "src/worker.ts"));',
    ],
  ])("the policy rejects %s from Tirion", async (_name, tirionExtra) => {
    const out = await setup().repair({ tirionExtra });
    expect(out.candidate.state).toBe("rejected");
    expect(out.candidate.candidateSha).toBeNull();
    expect(out.candidate.policyViolations.some((v) => v.startsWith("not-a-regular-file:"))).toBe(true);
  });
});

describe("the replay directory is a clean checkout of the candidate commit", () => {
  const SHADOW = "node_modules/pg/index.js";
  const LEAVE_SHADOW = `fs.mkdirSync(path.join(src, "node_modules/pg"), { recursive: true });
fs.writeFileSync(path.join(src, ${JSON.stringify(SHADOW)}), "module.exports = {};\\n");`;

  function expectCleanCheckout(worktree: string, out: RepairOutcome): void {
    expect(out.candidate.state).toBe("replaying");
    expect(out.worktree).toBe(worktree);
    expect(gitSync(worktree, ["rev-parse", "HEAD"])).toBe(out.candidate.candidateSha);
    expect(gitSync(worktree, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe(BRANCH);
    expect(gitSync(worktree, ["status", "--porcelain", "--ignored", "--untracked-files=all"])).toBe("");
    expect(fs.existsSync(path.join(worktree, SOURCE, "src/worker.ts"))).toBe(true);
  }

  it("drops git-ignored files left by Tirion before the test runs and before the replay", async () => {
    const { fx, runDir, worktree, repair } = setup();
    let seenByTest: boolean | null = null;
    const out = await repair({
      tirionExtra: LEAVE_SHADOW,
      duringTest: (dir) => {
        seenByTest = fs.existsSync(path.join(dir, SHADOW));
      },
    });
    expect(seenByTest).toBe(false);
    expect(fs.existsSync(path.join(worktree, SOURCE, SHADOW))).toBe(false);
    expectCleanCheckout(worktree, out);
    expectCheckedCommit(fx, runDir, out);
  });

  it("drops git-ignored files written by the candidate's test", async () => {
    const { fx, runDir, worktree, repair } = setup();
    const out = await repair({
      duringTest: (dir) => {
        fs.mkdirSync(path.join(dir, "node_modules/pg"), { recursive: true });
        fs.writeFileSync(path.join(dir, SHADOW), "module.exports = {};\n");
        fs.writeFileSync(path.join(dir, "test.log"), "output\n");
      },
    });
    expectCleanCheckout(worktree, out);
    expectCheckedCommit(fx, runDir, out);
  });

  it("repeats an interrupted repair from a clean state", async () => {
    const { fx, runDir, worktree, repair } = setup();
    // What a killed process leaves: a registered worktree on the attempt branch with a stray commit, edits and ignored files.
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
    gitSync(fx.repoTop, ["worktree", "add", "-q", "-b", BRANCH, worktree, fx.baseSha]);
    const src = path.join(worktree, SOURCE);
    fs.writeFileSync(path.join(src, "src/lab-hooks.ts"), "export const hooks = null;\n");
    gitSync(worktree, ["commit", "-q", "-a", "-m", "interrupted"]);
    fs.writeFileSync(path.join(src, "src/half.ts"), "half an edit\n");
    fs.mkdirSync(path.join(src, "node_modules/pg"), { recursive: true });
    fs.writeFileSync(path.join(src, SHADOW), "module.exports = {};\n");

    const out = await repair();
    expectCleanCheckout(worktree, out);
    expectCheckedCommit(fx, runDir, out);
    // Reconciliation in the runner reads candidate.json and expects the worktree at the same path.
    const stored = JSON.parse(fs.readFileSync(path.join(runDir, "repairs/cand_test0001/candidate.json"), "utf8")) as {
      candidateSha: string;
      state: string;
    };
    expect(stored).toMatchObject({ candidateSha: out.candidate.candidateSha, state: "replaying" });
  });

  it("assertCleanCheckout refuses an edited, polluted or moved checkout", async () => {
    const { fx, worktree, repair } = setup();
    const sha = (await repair()).candidate.candidateSha ?? "";
    await expect(assertCleanCheckout(worktree, sha)).resolves.toBeUndefined();
    await expect(assertCleanCheckout(worktree, fx.baseSha)).rejects.toThrow(/not at/);
    const log = path.join(worktree, "ignored.log");
    fs.writeFileSync(log, "x");
    await expect(assertCleanCheckout(worktree, sha)).rejects.toThrow(/ignored\.log/);
    fs.rmSync(log);
    fs.appendFileSync(path.join(worktree, SOURCE, "src/worker.ts"), "// late\n");
    await expect(assertCleanCheckout(worktree, sha)).rejects.toThrow(/worker\.ts/);
    fs.rmSync(path.join(worktree, ".git"));
    await expect(assertCleanCheckout(worktree, sha)).rejects.toThrow(/not a git worktree/);
  });
});
