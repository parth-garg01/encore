import { afterAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Candidate, Finding, Observation } from "@encore/contracts";
import { buildReviewPackage, renderReviewMarkdown, writeReviewPackage } from "../src/review-package.ts";

const SHA = "1234567890abcdef1234567890abcdef12345678";
const CASE = "case_0001";
const META = { schemaVersion: "encore/1", runId: "run_20261221T120000Z_test", correlationId: "t" } as const;

function finding(over: Partial<Finding> = {}): Finding {
  return {
    ...META,
    at: "2026-12-21T12:00:00.000Z",
    findingId: "fnd_checkout0001",
    fingerprint: "checkout:h2:one-charge-per-order",
    caseId: CASE,
    controlResult: "pass",
    violatedInvariants: ["one-charge-per-order"],
    hook: "H2",
    reproductions: 2,
    reproductionCaseIds: ["case_0002"],
    evidencePaths: [],
    replayCommand: "encore replay --case case_0001 --revision baseline",
    summary: "s",
    businessImpact: "b",
    status: "open",
    ...over,
  };
}

function candidate(over: Partial<Candidate> = {}): Candidate {
  return {
    ...META,
    at: "2026-12-21T12:30:00.000Z",
    candidateId: "cand_0001",
    findingId: "fnd_checkout0001",
    attempt: 1,
    state: "ready_for_review",
    transitions: [],
    parentSha: "a".repeat(40),
    candidateSha: SHA,
    branch: "encore/fix",
    patchHash: `sha256:${"b".repeat(64)}`,
    patchPath: "repairs/cand_0001/patch.diff",
    changedFiles: ["src/checkout.ts"],
    linesChanged: 10,
    editor: { tool: "tirion", sessionId: null, exitCode: 0, outcome: null, durationMs: null, summary: null },
    policyViolations: [],
    regressionTest: { path: "test/checkout.unit.test.ts", failsOnBaseline: true, passesOnCandidate: true },
    verification: [],
    gate: {
      status: "passed",
      revision: SHA,
      projectKey: "k",
      branch: null,
      pullRequest: null,
      analysisId: "AN1",
      url: "https://sonar.example.test/dashboard?id=k",
      conditions: [],
      issues: [],
      checkedAt: "2026-12-21T12:40:00.000Z",
      detail: "ok",
    },
    gateHistory: [],
    prUrl: null,
    limitations: [],
    recommendedAction: null,
    ...over,
  };
}

function observation(over: Partial<Observation> & { orders?: Array<[string, number, number, number]> }): Observation {
  const { orders = [["A", 1, 1, 1]], ...rest } = over;
  return {
    ...META,
    at: "2026-12-21T12:10:00.000Z",
    caseId: CASE,
    attempt: 1,
    kind: "exercise",
    revision: "baseline",
    sourceSha: "a".repeat(40),
    workerIdentity: "w",
    barrierEvents: [],
    hookReached: true,
    persistedRowIds: { charges: [], orders: [], receipts: [], attempts: [] },
    counts: orders.map(([orderId, charges, o, receipts]) => ({
      orderId,
      charges,
      successfulCharges: charges,
      orders: o,
      receipts,
      attempts: charges,
    })),
    invariants: [],
    finalJobStates: [],
    elapsedMs: 1,
    artifactHashes: {},
    verdict: "fail",
    verdictReason: "r",
    serviceVersions: {},
    ...rest,
  };
}

const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

describe("buildReviewPackage", () => {
  const obs = [
    observation({ at: "2026-12-21T12:01:00.000Z", orders: [["A", 5, 1, 1]] }),
    observation({
      at: "2026-12-21T12:05:00.000Z",
      orders: [
        ["A", 2, 1, 1],
        ["B", 2, 1, 1],
      ],
    }),
    observation({ at: "2026-12-21T12:06:00.000Z", verdict: "pass", orders: [["A", 9, 9, 9]] }),
    observation({
      at: "2026-12-21T12:20:00.000Z",
      kind: "replay",
      revision: "candidate",
      verdict: "pass",
      orders: [
        ["A", 1, 1, 1],
        ["B", 1, 1, 1],
      ],
    }),
    observation({ at: "2026-12-21T12:21:00.000Z", caseId: "case_other", kind: "replay", revision: "candidate", orders: [["Z", 7, 7, 7]] }),
  ];

  it("derives before/after from the latest failing baseline and the candidate replay", () => {
    const p = buildReviewPackage({
      finding: finding(),
      candidate: candidate({ verification: [{ caseId: CASE, verdict: "pass" }] }),
      observations: obs,
    });
    expect(p.beforeAfter).toEqual([
      { orderId: "A", before: { charges: 2, orders: 1, receipts: 1 }, after: { charges: 1, orders: 1, receipts: 1 } },
      { orderId: "B", before: { charges: 2, orders: 1, receipts: 1 }, after: { charges: 1, orders: 1, receipts: 1 } },
    ]);
    expect(p.commitSha).toBe(SHA);
    expect(p.branch).toBe("encore/fix");
    expect(p.patchPath).toBe("repairs/cand_0001/patch.diff");
    expect(p.regressionTestPath).toBe("test/checkout.unit.test.ts");
    expect(p.regressionResult).toEqual({ failsOnBaseline: true, passesOnCandidate: true });
    expect(p.qualityStatus).toBe("passed");
    expect(p.qualityUrl).toBe("https://sonar.example.test/dashboard?id=k");
    expect(p.unresolvedRisks).toEqual([]);
    expect(p.recommendedAction).toBe("Review the patch and regression test, then decide whether to merge manually.");
  });

  it("rewrites the replay command for the candidate revision, or appends it", () => {
    const p = buildReviewPackage({ finding: finding(), candidate: candidate(), observations: obs });
    expect(p.replayCommand).toBe("encore replay --case case_0001 --revision baseline");
    expect(p.candidateReplayCommand).toBe("encore replay --case case_0001 --revision candidate");
    const q = buildReviewPackage({
      finding: finding({ replayCommand: "encore replay --case case_0001" }),
      candidate: candidate(),
      observations: obs,
    });
    expect(q.candidateReplayCommand).toBe("encore replay --case case_0001 --revision candidate");
  });

  it("lists risks when the gate is unavailable, there is no candidate replay and the candidate is not ready", () => {
    const p = buildReviewPackage({
      finding: finding(),
      candidate: candidate({
        state: "needs_human",
        gate: null,
        limitations: ["only one hook covered"],
        policyViolations: ["touched package.json"],
      }),
      observations: [obs[0] as Observation],
    });
    expect(p.qualityStatus).toBe("unavailable");
    expect(p.qualityUrl).toBeNull();
    expect(p.unresolvedRisks).toEqual([
      "only one hook covered",
      "touched package.json",
      "Quality gate is unavailable; not approved.",
      "No independent candidate replay recorded.",
    ]);
    expect(p.recommendedAction).toBe("Do not merge; see unresolved risks.");
    expect(p.beforeAfter[0]?.after).toBeNull();
  });

  it("prefers the candidate's own recommended action", () => {
    const p = buildReviewPackage({
      finding: finding(),
      candidate: candidate({ recommendedAction: "Ask the owner first." }),
      observations: obs,
    });
    expect(p.recommendedAction).toBe("Ask the owner first.");
  });
});

describe("renderReviewMarkdown and writeReviewPackage", () => {
  const base = () =>
    buildReviewPackage({
      finding: finding(),
      candidate: candidate(),
      observations: [
        observation({ orders: [["A|B", 2, 1, 1]] }),
        observation({ kind: "replay", revision: "candidate", verdict: "pass", orders: [["A|B", 1, 1, 1]] }),
      ],
    });

  it("renders table, paths, commands, quality link and risks with pipes escaped", () => {
    const p = { ...base(), unresolvedRisks: ["risk one"], qualityStatus: "failed" };
    const md = renderReviewMarkdown(p);
    expect(md).toContain("| A\\|B | 2 / 1 / 1 | 1 / 1 / 1 |");
    expect(md).toContain("repairs/cand_0001/patch.diff");
    expect(md).toContain(SHA);
    expect(md).toContain("```sh\nencore replay --case case_0001 --revision baseline\n```");
    expect(md).toContain("```sh\nencore replay --case case_0001 --revision candidate\n```");
    expect(md).toContain("test/checkout.unit.test.ts");
    expect(md).toContain("https://sonar.example.test/dashboard?id=k");
    expect(md).toContain("- risk one");
  });

  it("writes review.json and review.md under repairs/<candidateId>", () => {
    const runDir = mkdtempSync(path.join(os.tmpdir(), "encore-review-"));
    tmpDirs.push(runDir);
    const p = base();
    const paths = writeReviewPackage(runDir, p);
    expect(paths.json).toBe(path.join(runDir, "repairs", "cand_0001", "review.json"));
    expect(paths.md).toBe(path.join(runDir, "repairs", "cand_0001", "review.md"));
    expect(JSON.parse(readFileSync(paths.json, "utf8"))).toEqual(p);
    expect(readFileSync(paths.md, "utf8")).toBe(renderReviewMarkdown(p));
    expect(existsSync(`${paths.json}.tmp`)).toBe(false);
  });

  it("rejects a candidate id that could escape the run directory", () => {
    const runDir = mkdtempSync(path.join(os.tmpdir(), "encore-review-"));
    tmpDirs.push(runDir);
    expect(() => writeReviewPackage(runDir, { ...base(), candidateId: "../evil" })).toThrow();
  });
});
