import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Candidate, GateEvidence, RepairRequest, RepairResult } from "@encore/contracts";
import { newCandidate } from "@encore/repair";
import type { RepairDeps } from "@encore/repair";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  pathPolicyViolations,
  candidateSourceDir,
  createGateAdapter,
  createRepairAdapter,
  labOptions,
  loadRealDeps,
  isUnavailable,
  repairWorktreePath,
  runDirOf,
  sourcePrefixOf,
} from "../src/deps.ts";
import { repoRoot } from "../src/paths.ts";

let tmp = "";
beforeAll(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "encore-real-deps-")));
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const candidateId = "cand_0123456789abcdef";
const sha = "a".repeat(40);

function request(attempt: number, extra: Partial<RepairRequest> = {}): RepairRequest {
  return {
    runId: "run_0123456789abcdef",
    findingId: "fnd_0123456789abcdef",
    candidateId,
    attempt,
    baseSha: sha,
    repoRoot: tmp,
    sandboxRoot: join(tmp, "runs", "run_0123456789abcdef", "repairs", candidateId),
    editablePaths: ["src"],
    protectedPaths: [],
    evidencePacket: JSON.stringify({ previousFailures: ["replay failed", "charged twice"] }),
    timeoutS: 60,
    ...extra,
  };
}

async function repairDepsFor(req: RepairRequest): Promise<RepairDeps> {
  const seen: RepairDeps[] = [];
  const adapter = createRepairAdapter({
    runRepair: async (_req, deps) => {
      seen.push(deps);
      return {} as RepairResult;
    },
    runRegressionTest: async () => ({ passed: true, failureKind: null, output: "" }),
    env: { MARKER: "1" },
  });
  await adapter(req);
  return seen[0]!;
}

describe("lab options", () => {
  it("uses the git toplevel of the target source and has no runsRoot", () => {
    const env = { ENCORE_PORT_BASE: "15100" };
    expect(labOptions(env, join(repoRoot(), "examples", "checkout"))).toStrictEqual({
      repoRoot: realpathSync(repoRoot()),
      portBase: 15100,
      env,
    });
    expect(labOptions({}, repoRoot()).portBase).toBe(14000);
  });
});

describe("repair adapter", () => {
  it("derives the run directory from the sandbox root and refuses any other layout", () => {
    expect(runDirOf(request(1))).toBe(join(tmp, "runs", "run_0123456789abcdef"));
    expect(() => runDirOf(request(1, { sandboxRoot: join(tmp, "elsewhere", candidateId) }))).toThrow(/is not <runDir>/);
    expect(() => runDirOf(request(1, { sandboxRoot: join("runs", "r", "repairs", candidateId) }))).toThrow(/is not <runDir>/);
  });

  it("passes no previous candidate on attempt 1", async () => {
    const deps = await repairDepsFor(request(1));
    expect(deps.runDir).toBe(join(tmp, "runs", "run_0123456789abcdef"));
    expect(deps.env).toEqual({ MARKER: "1" });
    expect(deps.previous).toBeUndefined();
    expect(deps.followUp).toBeUndefined();
  });

  it("loads the previous candidate and the follow-up text on attempt 2", async () => {
    const req = request(2);
    const previous: Candidate = newCandidate(request(1));
    mkdirSync(req.sandboxRoot, { recursive: true });
    writeFileSync(join(req.sandboxRoot, "candidate.json"), JSON.stringify(previous));
    const deps = await repairDepsFor(req);
    expect(deps.previous).toEqual(previous);
    expect(deps.followUp).toBe("replay failed\ncharged twice");
    expect((await repairDepsFor(request(2, { evidencePacket: '{"clipped' }))).followUp).toBeNull();
    expect((await repairDepsFor(request(2, { evidencePacket: '{"previousFailures":[]}' }))).followUp).toBeNull();
  });
});

describe("gate adapter", () => {
  const candidate = { candidateSha: sha, branch: "encore/repair/x/a1" } as Candidate;

  it("is null without SONAR_TOKEN", async () => {
    const real = await loadRealDeps({ runsRoot: tmp, env: { SONAR_ORGANIZATION: "o", SONAR_PROJECT_KEY: "p" } });
    if (isUnavailable(real)) throw new Error(real.unavailable.detail);
    expect(real.gate).toBeNull();
    expect(real.publish).toBeNull();
    expect(createGateAdapter(null)).toBeNull();
  });

  it("with publishing on, a public project needs no token", async () => {
    const env = { ENCORE_PUBLISH: "true", SONAR_ORGANIZATION: "o", SONAR_PROJECT_KEY: "p" };
    const real = await loadRealDeps({ runsRoot: tmp, env });
    if (isUnavailable(real)) throw new Error(real.unavailable.detail);
    expect(real.gate).not.toBeNull();
    // No ENCORE_GITHUB_REPO: refused before any request.
    await expect(real.publish!({ ...newCandidate(request(1)), candidateSha: sha }, null)).rejects.toThrow(/must be owner\/name/);
  });

  it("polls the pull request of the candidate for the configured time", async () => {
    const calls: unknown[][] = [];
    const client = { configured: true, waitForGate: async (...args: unknown[]) => (calls.push(args), {} as GateEvidence) };
    const published = { ...candidate, prUrl: "https://github.com/acme/shop/pull/41" } as Candidate;
    await createGateAdapter(client)!(published);
    await createGateAdapter(client, { ENCORE_GATE_TIMEOUT_S: "90", ENCORE_GATE_POLL_S: "30" })!(published);
    const target = { sha, branch: "encore/repair/x/a1", pullRequest: "41" };
    expect(calls).toEqual([
      [target, { maxPolls: 61, baseDelayMs: 20_000, maxDelayMs: 20_000 }],
      [target, { maxPolls: 4, baseDelayMs: 30_000, maxDelayMs: 30_000 }],
    ]);
  });

  it("waits for the gate of the candidate's commit and branch", async () => {
    const calls: unknown[] = [];
    const answer = { status: "pending" } as GateEvidence;
    const gate = createGateAdapter({
      configured: true,
      waitForGate: async (target) => {
        calls.push(target);
        return answer;
      },
    });
    expect(await gate!(candidate)).toBe(answer);
    expect(calls).toEqual([{ sha, branch: "encore/repair/x/a1" }]);
    expect((await gate!({ ...candidate, candidateSha: null })).status).toBe("unavailable");
    expect(calls).toHaveLength(1);
  });
});

describe("candidate worktree paths", () => {
  it("recovers the worktree of the attempt, falling back to the fixture layout only for fixtures", () => {
    const sandbox = join(tmp, "sandbox");
    const real = join(sandbox, `${candidateId}-a2`);
    expect(repairWorktreePath(sandbox, candidateId, 2, false)).toBe(real);
    expect(repairWorktreePath(sandbox, candidateId, 2, true)).toBe(join(sandbox, "worktree"));
    mkdirSync(real, { recursive: true });
    expect(repairWorktreePath(sandbox, candidateId, 2, true)).toBe(real);
  });

  it("replays the target source inside the worktree", () => {
    const prefix = sourcePrefixOf(join(repoRoot(), "examples", "checkout"));
    expect(prefix).toBe(join("examples", "checkout"));
    expect(candidateSourceDir(tmp, prefix, false)).toBe(join(tmp, "examples", "checkout"));
    expect(sourcePrefixOf(tmp)).toBeNull();
    expect(candidateSourceDir(tmp, null, true)).toBe(tmp);
    expect(candidateSourceDir(tmp, prefix, true)).toBe(tmp);
    expect(() => candidateSourceDir(tmp, null, false)).toThrow(/not in a git checkout/);
  });
});

describe("pathPolicyViolations (D-007)", () => {
  const editable = ["src/worker.ts", "src/orders.ts", "test/regression"];
  const protectedPaths = ["src/lab-hooks.ts", "provider"];
  it("accepts checkout-relative files inside the target's editable paths", () => {
    expect(
      pathPolicyViolations(
        ["examples/checkout/src/orders.ts", "examples/checkout/test/regression/x.test.ts"],
        "examples/checkout",
        editable,
        protectedPaths,
      ),
    ).toEqual([]);
  });
  it("rejects files outside the target source, outside editable paths, or in protected paths", () => {
    expect(
      pathPolicyViolations(
        ["package.json", "examples/checkout/src/api.ts", "examples/checkout/src/lab-hooks.ts", "examples/checkoutx/src/orders.ts"],
        "examples/checkout",
        editable,
        protectedPaths,
      ),
    ).toEqual([
      "outside the target source: package.json",
      "outside editablePaths: examples/checkout/src/api.ts",
      "outside editablePaths: examples/checkout/src/lab-hooks.ts",
      "touches protectedPaths: examples/checkout/src/lab-hooks.ts",
      "outside the target source: examples/checkoutx/src/orders.ts",
    ]);
  });
  it("checks paths as given when there is no prefix (fixture source)", () => {
    expect(pathPolicyViolations(["src/orders.ts", "provider/x.ts"], null, editable, protectedPaths)).toEqual([
      "outside editablePaths: provider/x.ts",
      "touches protectedPaths: provider/x.ts",
    ]);
  });
});
