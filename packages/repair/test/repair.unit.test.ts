import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

// Each test drives real git worktrees and child processes; 5 s is too tight under parallel load (D-027).
vi.setConfig({ testTimeout: 20_000 });
import { Candidate, SCHEMA_VERSION } from "@encore/contracts";
import type { RepairRequest } from "@encore/contracts";
import { formatChanged } from "../src/format.ts";
import { advanceCandidate, newCandidate, runRepair } from "../src/repair.ts";
import type { RegressionRunResult, RepairDeps } from "../src/repair.ts";
import { FAKE_TIRION, gitSync, makeFixtureRepo } from "./helpers.ts";
import type { FixtureRepo } from "./helpers.ts";

const fixtures: FixtureRepo[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.cleanup();
});

const MARKER = "idempotency-fix-marker";

function setup() {
  const fx = makeFixtureRepo();
  fixtures.push(fx);
  const calls: string[] = [];
  const events: string[] = [];
  const runRegressionTest = async (dir: string, rel: string): Promise<RegressionRunResult> => {
    calls.push(dir);
    expect(fs.existsSync(path.join(dir, rel))).toBe(true);
    const worker = fs.readFileSync(path.join(dir, "src", "worker.ts"), "utf8");
    return worker.includes(MARKER)
      ? { passed: true, failureKind: null, output: "ok" }
      : { passed: false, failureKind: "assertion", output: "expected one charge" };
  };
  const request = (over: Partial<RepairRequest> = {}): RepairRequest => ({
    runId: "run_test0001",
    findingId: "fnd_test0001",
    candidateId: "cand_test0001",
    attempt: 1,
    baseSha: fx.baseSha,
    repoRoot: fx.sourceDir,
    sandboxRoot: fx.sandboxRoot,
    editablePaths: ["src", "test/regression"],
    protectedPaths: ["src/lab-hooks.ts"],
    evidencePacket: "Observed: 2 charges for order A\nExpected: 1 charge",
    timeoutS: 30,
    ...over,
  });
  const deps = (mode: string, over: Partial<RepairDeps> = {}): RepairDeps => ({
    runDir: fx.runDir,
    runRegressionTest,
    tirionBin: FAKE_TIRION,
    env: { ...process.env, FAKE_TIRION_MODE: mode },
    onEvent: (e) => events.push(`${e.action}:${e.status}`),
    ...over,
  });
  return { fx, calls, events, request, deps, candDir: path.join(fx.runDir, "repairs", "cand_test0001") };
}

describe("formatting the repair", () => {
  it("formats changed files with the main checkout's Prettier before the commit, and reads no configuration of the editor", async () => {
    const { fx, request, deps } = setup();
    const modules = path.join(fx.repoTop, "node_modules");
    fs.mkdirSync(modules);
    fs.symlinkSync(path.dirname(fileURLToPath(import.meta.resolve("prettier/package.json"))), path.join(modules, "prettier"));
    fs.writeFileSync(path.join(fx.repoTop, ".prettierrc.json"), '{ "singleQuote": true }');
    const out = await runRepair(request(), deps("good"));
    expect(out.candidate.state).toBe("replaying");
    const test = gitSync(fx.repoTop, ["show", `${out.candidate.candidateSha}:examples/shop/test/regression/duplicate-charge.test.ts`]);
    expect(test).toContain("import { expect, it } from 'vitest';");
    expect(fs.readFileSync(path.join(fx.runDir, out.candidate.patchPath ?? ""), "utf8")).toContain("+import { expect, it } from 'vitest';");
  });

  it("skips links, deleted files and files that do not parse", async () => {
    const { fx } = setup();
    fs.mkdirSync(path.join(fx.repoTop, "node_modules"));
    const real = path.dirname(fileURLToPath(import.meta.resolve("prettier/package.json")));
    fs.symlinkSync(real, path.join(fx.repoTop, "node_modules", "prettier"));
    const ugly = "const  a=1\n";
    fs.writeFileSync(path.join(fx.runDir, "outside.ts"), ugly);
    fs.symlinkSync(path.join(fx.runDir, "outside.ts"), path.join(fx.sandboxRoot, "link.ts"));
    fs.writeFileSync(path.join(fx.sandboxRoot, "broken.ts"), "const = ;");
    fs.writeFileSync(path.join(fx.sandboxRoot, "ok.ts"), ugly);
    const files = ["link.ts", "gone.ts", "broken.ts", "ok.ts", "note.md"];
    expect(await formatChanged(fx.repoTop, fx.sandboxRoot, files)).toEqual(["ok.ts"]);
    expect(fs.readFileSync(path.join(fx.runDir, "outside.ts"), "utf8")).toBe(ugly);
    expect(fs.readFileSync(path.join(fx.sandboxRoot, "ok.ts"), "utf8")).toBe("const a = 1;\n");
  });
});

describe("runRepair", () => {
  it("good path: commits on the attempt branch and hands over for replay", async () => {
    const { fx, calls, events, request, deps, candDir } = setup();
    const out = await runRepair(request(), deps("good"));
    const c = out.candidate;
    expect(out.tirion?.classification).toBe("success");
    expect(c.state).toBe("replaying");
    expect(out.retryable).toBe(false);
    expect(c.policyViolations).toEqual([]);
    expect(c.transitions.map((t) => `${t.from}>${t.to}`)).toEqual(["proposed>editing", "editing>replaying"]);

    const branch = "encore/repair/fnd_test0001/a1";
    expect(c.branch).toBe(branch);
    expect(c.candidateSha).toBe(gitSync(fx.repoTop, ["rev-parse", branch]));
    expect(c.candidateSha).not.toBe(fx.baseSha);
    expect(c.parentSha).toBe(fx.baseSha);
    expect(gitSync(fx.repoTop, ["log", "-1", "--format=%s", branch])).toBe("fix(checkout): repair fnd_test0001 attempt 1");

    expect(out.worktree).toBe(path.join(fx.sandboxRoot, "cand_test0001-a1"));
    expect(fs.existsSync(path.join(out.worktree ?? "", "examples/shop/src/worker.ts"))).toBe(true);
    expect(fs.existsSync(`${out.worktree}-baseline`)).toBe(false);

    for (const f of ["patch.diff", "candidate.json", "policy.json", "request.md", "tirion-result.json"]) {
      expect(fs.existsSync(path.join(candDir, f)), f).toBe(true);
    }
    expect(fs.existsSync(path.join(out.evidenceDir, "regression.json"))).toBe(true);
    expect(out.evidenceDir).toBe(path.join(candDir, "attempts", "a1"));
    expect(Candidate.parse(JSON.parse(fs.readFileSync(path.join(candDir, "candidate.json"), "utf8"))).state).toBe("replaying");
    expect(c.patchPath).toBe("repairs/cand_test0001/patch.diff");
    expect(c.patchHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(c.changedFiles.sort()).toEqual(["examples/shop/src/worker.ts", "examples/shop/test/regression/duplicate-charge.test.ts"]);
    expect(c.linesChanged).toBeGreaterThan(0);
    expect(c.editor).toMatchObject({
      tool: "tirion",
      sessionId: "sess_fake",
      exitCode: 0,
      outcome: "success",
      summary: "Added idempotency key",
    });
    expect(c.regressionTest).toEqual({ path: "test/regression/duplicate-charge.test.ts", failsOnBaseline: true, passesOnCandidate: true });
    expect(fs.readFileSync(path.join(candDir, "request.md"), "utf8")).toContain("examples/shop/src");

    // candidate first, then the disposable baseline in a different directory
    expect(calls).toHaveLength(2);
    expect(calls[0]).toBe(path.join(fx.sandboxRoot, "cand_test0001-a1", "examples/shop"));
    expect(calls[1]).not.toBe(calls[0]);
    expect(calls[1]).toBe(path.join(fx.sandboxRoot, "cand_test0001-a1-baseline", "examples/shop"));
    expect(events).toEqual([
      "repair.started:started",
      "tirion.finished:ok",
      "policy.checked:ok",
      "regression.checked:ok",
      "repair.committed:ok",
    ]);
    expect(c.schemaVersion).toBe(SCHEMA_VERSION);
  });

  it("protected edit is rejected with a protected violation and the worktree is removed", async () => {
    const { fx, request, deps, candDir } = setup();
    const out = await runRepair(request(), deps("protected"));
    expect(out.candidate.state).toBe("rejected");
    expect(out.retryable).toBe(false);
    expect(out.worktree).toBeNull();
    expect(out.candidate.policyViolations.some((v) => v.startsWith("protected:"))).toBe(true);
    expect(out.policy?.ok).toBe(false);
    expect(fs.existsSync(path.join(fx.sandboxRoot, "cand_test0001-a1"))).toBe(false);
    expect(gitSync(fx.repoTop, ["worktree", "list"])).not.toContain("cand_test0001");
    expect(fs.existsSync(path.join(candDir, "candidate.json"))).toBe(true);
    expect(fs.readFileSync(path.join(candDir, "patch.diff"), "utf8")).toContain("lab-hooks.ts");
  });

  it.each([
    ["retries", "retries-disabled"],
    ["dedupe", "dedupe-by-customer-amount"],
    ["empty", "empty"],
  ])("mode %s is rejected for %s", async (mode, code) => {
    const { request, deps } = setup();
    const out = await runRepair(request(), deps(mode));
    expect(out.candidate.state).toBe("rejected");
    expect(out.retryable).toBe(false);
    expect(out.candidate.policyViolations.some((v) => v.startsWith(`${code}:`))).toBe(true);
  });

  it("exit75 on attempt 1 is rejected and retryable; the partial diff is kept and the worktree reset", async () => {
    const { fx, request, deps, candDir } = setup();
    const out = await runRepair(request(), deps("exit75"));
    expect(out.tirion?.classification).toBe("connection-lost");
    expect(out.candidate.state).toBe("rejected");
    expect(out.retryable).toBe(true);
    expect(out.worktree).toBeNull();
    expect(out.candidate.limitations.join("\n")).toContain("Tirion connection-lost");
    expect(fs.readFileSync(path.join(candDir, "patch.diff"), "utf8")).toContain("partial-edit-marker");
    expect(fs.existsSync(path.join(fx.sandboxRoot, "cand_test0001-a1"))).toBe(false);
    expect(gitSync(fx.repoTop, ["status", "--porcelain"])).toBe("");
  });

  it("exit75 on attempt 2 routes to needs_human", async () => {
    const { request, deps } = setup();
    const out = await runRepair(request({ attempt: 2 }), deps("exit75"));
    expect(out.candidate.state).toBe("needs_human");
    expect(out.retryable).toBe(false);
    expect(out.candidate.attempt).toBe(2);
  });

  it("malformed output is rejected even with exit 0", async () => {
    const { request, deps } = setup();
    const out = await runRepair(request(), deps("malformed"));
    expect(out.tirion?.classification).toBe("malformed");
    expect(out.candidate.state).toBe("rejected");
    expect(out.retryable).toBe(true);
    expect(out.worktree).toBeNull();
  });

  it("T16: a refusal is rejected with its outcome kept, and nothing is committed or tested", async () => {
    const { fx, calls, request, deps, candDir } = setup();
    const out = await runRepair(request(), deps("refusal"));
    expect(out.tirion?.classification).toBe("refusal");
    expect(out.candidate.state).toBe("rejected");
    expect(out.candidate.candidateSha).toBeNull();
    expect(out.candidate.limitations.join("\n")).toContain("Tirion refusal");
    expect(out.worktree).toBeNull();
    expect(calls).toEqual([]);
    expect(fs.existsSync(path.join(candDir, "tirion-result.json"))).toBe(true);
    expect(fs.existsSync(path.join(candDir, "candidate.json"))).toBe(true);
    expect(gitSync(fx.repoTop, ["worktree", "list"])).not.toContain("cand_test0001");
    expect(gitSync(fx.repoTop, ["rev-parse", "main"])).toBe(fx.baseSha);
  });

  it("T16: a Tirion timeout (exit 143) keeps the partial edit as evidence and never commits it", async () => {
    const { fx, calls, request, deps, candDir } = setup();
    // Tirion stand-in: half an edit, no JSON, and the exit code of a process ended by its own time limit.
    const bin = path.join(fx.runDir, "timeout-tirion.mjs");
    fs.writeFileSync(
      bin,
      `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const cwd = process.argv[process.argv.indexOf("-C") + 1];
fs.appendFileSync(path.join(cwd, "examples/shop/src/worker.ts"), "// partial-edit-marker\\n");
process.exit(143);
`,
      { mode: 0o755 },
    );
    const out = await runRepair(request(), deps("good", { tirionBin: bin }));
    expect(out.tirion?.classification).toBe("timeout");
    expect(out.candidate.state).toBe("rejected");
    expect(out.candidate.candidateSha).toBeNull();
    expect(out.worktree).toBeNull();
    expect(calls).toEqual([]);
    expect(fs.readFileSync(path.join(candDir, "patch.diff"), "utf8")).toContain("partial-edit-marker");
    expect(fs.existsSync(path.join(fx.sandboxRoot, "cand_test0001-a1"))).toBe(false);
    expect(fs.readFileSync(path.join(fx.sourceDir, "src/worker.ts"), "utf8")).not.toContain("partial-edit-marker");

    // The second attempt is the last one: the same failure goes to a person.
    const last = await runRepair(request({ attempt: 2 }), deps("good", { tirionBin: bin }));
    expect(last.candidate.state).toBe("needs_human");
    expect(last.retryable).toBe(false);
  });

  it("a spawn failure is rejected and leaves no worktree", async () => {
    const { fx, request, deps } = setup();
    const out = await runRepair(request(), deps("good", { tirionBin: path.join(fx.sandboxRoot, "missing") }));
    expect(out.tirion?.classification).toBe("spawn-error");
    expect(out.candidate.state).toBe("rejected");
    expect(fs.existsSync(path.join(fx.sandboxRoot, "cand_test0001-a1"))).toBe(false);
  });

  it("a baseline that fails only with a compile error is rejected", async () => {
    const { fx, request, deps } = setup();
    const out = await runRepair(
      request(),
      deps("good", {
        runRegressionTest: async (dir) => {
          const fixed = fs.readFileSync(path.join(dir, "src", "worker.ts"), "utf8").includes(MARKER);
          return fixed ? { passed: true, failureKind: null, output: "ok" } : { passed: false, failureKind: "compile", output: "TS2304" };
        },
      }),
    );
    expect(out.candidate.state).toBe("rejected");
    expect(out.retryable).toBe(true);
    expect(out.candidate.regressionTest).toEqual({
      path: "test/regression/duplicate-charge.test.ts",
      failsOnBaseline: false,
      passesOnCandidate: true,
    });
    expect(out.worktree).toBeNull();
    expect(fs.existsSync(path.join(fx.sandboxRoot, "cand_test0001-a1"))).toBe(false);
    expect(fs.existsSync(path.join(fx.sandboxRoot, "cand_test0001-a1-baseline"))).toBe(false);
  });

  it("a regression test that also passes on the baseline is rejected", async () => {
    const { request, deps } = setup();
    const out = await runRepair(
      request(),
      deps("good", { runRegressionTest: async () => ({ passed: true, failureKind: null, output: "ok" }) }),
    );
    expect(out.candidate.state).toBe("rejected");
    expect(out.candidate.regressionTest.failsOnBaseline).toBe(false);
  });

  it("a regression test that fails on the candidate is rejected without a baseline run", async () => {
    const { request, deps } = setup();
    let n = 0;
    const out = await runRepair(
      request(),
      deps("good", {
        runRegressionTest: async () => {
          n++;
          return { passed: false, failureKind: "assertion", output: "no" };
        },
      }),
    );
    expect(n).toBe(1);
    expect(out.candidate.state).toBe("rejected");
    expect(out.candidate.regressionTest.passesOnCandidate).toBe(false);
  });

  it("an unexpected error ends in needs_human and still writes candidate.json", async () => {
    const { request, deps, candDir } = setup();
    const out = await runRepair(
      request(),
      deps("good", {
        runRegressionTest: async () => {
          throw new Error("runner exploded");
        },
      }),
    );
    expect(out.candidate.state).toBe("needs_human");
    expect(out.candidate.limitations.join("\n")).toContain("runner exploded");
    expect(out.worktree).toBeNull();
    expect(fs.existsSync(path.join(candDir, "candidate.json"))).toBe(true);
  });

  it("continues a candidate after a failed replay: attempt 2 is recorded", async () => {
    const { fx, request, deps, candDir } = setup();
    const first = await runRepair(request(), deps("good"));
    expect(first.candidate.state).toBe("replaying");
    const second = await runRepair(
      request({ attempt: 2 }),
      deps("good", { previous: first.candidate, followUp: "replay still shows two charges" }),
    );
    expect(second.candidate.attempt).toBe(2);
    expect(second.candidate.state).toBe("replaying");
    expect(second.candidate.branch).toBe("encore/repair/fnd_test0001/a2");
    expect(second.candidate.transitions.map((t) => `${t.from}>${t.to}@${t.attempt}`)).toEqual([
      "proposed>editing@1",
      "editing>replaying@1",
      "replaying>editing@2",
      "editing>replaying@2",
    ]);
    expect(second.worktree).toBe(path.join(fx.sandboxRoot, "cand_test0001-a2"));
    expect(fs.readFileSync(path.join(second.evidenceDir, "request.md"), "utf8")).toContain("replay still shows two charges");
    expect(fs.existsSync(path.join(candDir, "attempts", "a1", "request.md"))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(candDir, "candidate.json"), "utf8")).attempt).toBe(2);
  });

  it("validates the request before doing anything", async () => {
    const { fx, request, deps } = setup();
    await expect(runRepair(request({ attempt: 3 }), deps("good"))).rejects.toThrow(/attempt/);
    await expect(runRepair(request({ findingId: "bad id" }), deps("good"))).rejects.toThrow();
    await expect(runRepair(request({ baseSha: "abc" }), deps("good"))).rejects.toThrow();
    expect(fs.readdirSync(fx.sandboxRoot)).toEqual([]);
  });
});

describe("advanceCandidate", () => {
  const req: RepairRequest = {
    runId: "run_test0001",
    findingId: "fnd_test0001",
    candidateId: "cand_test0001",
    attempt: 1,
    baseSha: "a".repeat(40),
    repoRoot: "/x",
    sandboxRoot: "/y",
    editablePaths: [],
    protectedPaths: [],
    evidencePacket: "",
    timeoutS: 1,
  };

  it("records transitions and increments the attempt when re-entering editing", () => {
    const clock = () => Date.parse("2026-01-01T00:00:00Z");
    let c = newCandidate(req, clock);
    expect(Candidate.parse(c).state).toBe("proposed");
    c = advanceCandidate(c, "editing", "start", clock);
    c = advanceCandidate(c, "replaying", "committed", clock);
    c = advanceCandidate(c, "editing", "replay failed", clock);
    expect(c.attempt).toBe(2);
    expect(c.transitions.at(-1)).toEqual({
      from: "replaying",
      to: "editing",
      reason: "replay failed",
      attempt: 2,
      at: "2026-01-01T00:00:00.000Z",
    });
  });

  it("throws on an illegal transition", () => {
    const c = newCandidate(req);
    expect(() => advanceCandidate(c, "replaying", "skip ahead")).toThrow(/illegal repair transition/);
    const done = advanceCandidate(advanceCandidate(c, "editing", "x"), "rejected", "x");
    expect(() => advanceCandidate(done, "editing", "x")).toThrow(/illegal/);
  });

  it("throws when the attempt budget is exhausted", () => {
    let c = newCandidate({ ...req, attempt: 2 }, Date.now);
    c = advanceCandidate(advanceCandidate(c, "editing", "x"), "replaying", "x");
    expect(() => advanceCandidate(c, "editing", "again")).toThrow(/budget/);
  });
});
