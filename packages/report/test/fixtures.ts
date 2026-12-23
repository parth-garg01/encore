import { Candidate, CaseRecord, EventRecord, Finding, Observation, RunRecord, SCHEMA_VERSION } from "@encore/contracts";
import type { GateEvidence, RunSnapshot } from "@encore/contracts";

export const RUN_ID = "run_20261221T120000Z_test01";
export const BASE_SHA = "a".repeat(40);
export const CAND_SHA = "b".repeat(40);
export const T0 = "2026-12-21T12:00:00Z";
export const T1 = "2026-12-21T18:30:15Z";
export const FP = "checkout:h2:one-charge-per-order:duplicate-sequential";
const DIGEST_A = `sha256:${"c".repeat(64)}`;
const DIGEST_B = `sha256:${"d".repeat(64)}`;

const meta = { schemaVersion: SCHEMA_VERSION, runId: RUN_ID, at: T0, correlationId: RUN_ID };

export function makeRun(over: Record<string, unknown> = {}): RunRecord {
  return RunRecord.parse({
    ...meta,
    baseSha: BASE_SHA,
    manifestDigest: DIGEST_A,
    target: "checkout",
    profile: "overnight",
    seed: 7,
    startedAt: T0,
    deadline: null,
    endedAt: T1,
    modelProfile: "synthetic-model-v1",
    qualifying: true,
    limits: { maxCases: 10, modelCallBudget: 100, modelCallTimeoutS: 60 },
    status: "completed",
    ...over,
  });
}

export function makeCase(n: number, phase: CaseRecord["phase"], over: Record<string, unknown> = {}): CaseRecord {
  return CaseRecord.parse({
    ...meta,
    caseId: `case_${String(n).padStart(4, "0")}`,
    target: "checkout",
    workflow: "checkout",
    phase,
    revision: "baseline",
    seed: n,
    hook: "H2",
    deliveryPattern: "duplicate-sequential",
    inputs: [{ orderId: "A", customerId: "cust_a", amountPaise: 50000, currency: "INR", recipient: "a@example.test" }],
    expectedInvariants: ["one-charge-per-order"],
    sourceSha: BASE_SHA,
    reason: "synthetic case for report tests",
    ...over,
  });
}

export function makeObservation(n: number, verdict: Observation["verdict"], over: Record<string, unknown> = {}): Observation {
  return Observation.parse({
    ...meta,
    caseId: `case_${String(n).padStart(4, "0")}`,
    attempt: 1,
    kind: "exercise",
    revision: "baseline",
    sourceSha: BASE_SHA,
    workerIdentity: "worker-1",
    barrierEvents: [],
    hookReached: true,
    persistedRowIds: { charges: [], orders: [], receipts: [], attempts: [] },
    counts: [],
    invariants: [],
    finalJobStates: [],
    elapsedMs: 1200,
    artifactHashes: {},
    verdict,
    verdictReason: "synthetic",
    ...over,
  });
}

export function makeFinding(id: string, fingerprint: string, over: Record<string, unknown> = {}): Finding {
  return Finding.parse({
    ...meta,
    findingId: id,
    fingerprint,
    caseId: "case_0001",
    controlResult: "pass",
    violatedInvariants: ["one-charge-per-order"],
    hook: "H2",
    reproductions: 2,
    reproductionCaseIds: ["case_0001", "case_0002"],
    evidencePaths: ["evidence/case_0001/observation.json"],
    replayCommand: "npx encore replay --finding fnd_20261221T120500Z_aaaa01",
    summary: "A restarted worker charged the same order twice.",
    businessImpact: "A customer could be charged twice for one order.",
    status: "repair-proposed",
    ...over,
  });
}

export function makeGate(over: Record<string, unknown> = {}): GateEvidence {
  return {
    status: "passed",
    revision: CAND_SHA,
    projectKey: "encore-demo",
    branch: "encore/fix-1",
    pullRequest: null,
    analysisId: "AX-1",
    url: "https://sonarcloud.io/summary/new_code?id=encore-demo&branch=encore%2Ffix-1",
    conditions: [],
    issues: [],
    checkedAt: "2026-12-21T17:00:00Z",
    detail: "Quality gate passed",
    ...over,
  } as GateEvidence;
}

export function makeCandidate(id: string, findingId: string, over: Record<string, unknown> = {}): Candidate {
  return Candidate.parse({
    ...meta,
    candidateId: id,
    findingId,
    attempt: 1,
    state: "ready_for_review",
    parentSha: BASE_SHA,
    candidateSha: CAND_SHA,
    branch: "encore/fix-1",
    patchHash: DIGEST_B,
    patchPath: "patches/fix-1.patch",
    changedFiles: ["src/worker.ts", "test/idempotency.test.ts"],
    linesChanged: 24,
    editor: { tool: "tirion", sessionId: "sess-1", exitCode: 0, outcome: "ok", durationMs: 4000, summary: "Added an idempotency key." },
    policyViolations: [],
    regressionTest: { path: "test/idempotency.test.ts", failsOnBaseline: true, passesOnCandidate: true },
    verification: [{ caseId: "case_0001", verdict: "pass" }],
    gate: makeGate(),
    gateHistory: [],
    prUrl: null,
    recommendedAction: null,
    ...over,
  });
}

export function makeEvent(seq: number, over: Record<string, unknown> = {}): EventRecord {
  return EventRecord.parse({
    schemaVersion: SCHEMA_VERSION,
    runId: RUN_ID,
    seq,
    at: `2026-12-21T12:${String(seq).padStart(2, "0")}:00Z`,
    elapsedMs: seq * 1000,
    actor: "controller",
    action: "case.finished",
    status: "ok",
    correlationId: RUN_ID,
    ...over,
  });
}

function base(over: Partial<RunSnapshot>): RunSnapshot {
  return {
    run: makeRun(),
    cases: [],
    observations: [],
    findings: [],
    candidates: [],
    events: [],
    capabilities: [],
    checkpoints: [],
    counters: { modelCalls: 0, resumes: 0, reusedOperations: 0 },
    runDir: "/runs/encore-run",
    ...over,
  };
}

export function emptySnapshot(): RunSnapshot {
  return base({});
}

export function allClearSnapshot(): RunSnapshot {
  return base({
    cases: [makeCase(1, "passed"), makeCase(2, "passed"), makeCase(3, "passed")],
    observations: [makeObservation(1, "pass"), makeObservation(2, "pass"), makeObservation(3, "pass")],
    events: [makeEvent(1), makeEvent(2)],
    counters: { modelCalls: 9, resumes: 0, reusedOperations: 0 },
  });
}

/** 1 distinct finding reproduced twice plus one extra failing attempt, a verified and a rejected candidate. */
export function defectSnapshot(): RunSnapshot {
  const findingId = "fnd_20261221T120500Z_aaaa01";
  const rejectedFinding = "fnd_20261221T121500Z_bbbb02";
  return base({
    cases: [
      makeCase(1, "reproduced"),
      makeCase(2, "reproduced"),
      makeCase(3, "passed"),
      makeCase(4, "inconclusive"),
      makeCase(5, "blocked"),
      makeCase(6, "exercising"),
    ],
    observations: [
      makeObservation(1, "fail"),
      makeObservation(2, "fail"),
      makeObservation(2, "fail", { attempt: 2 }),
      makeObservation(3, "pass"),
      makeObservation(4, "inconclusive"),
      makeObservation(5, "blocked"),
    ],
    findings: [
      makeFinding(findingId, FP),
      makeFinding(rejectedFinding, "checkout:h3:one-receipt-per-order:single", {
        violatedInvariants: ["one-receipt-per-order"],
        hook: "H3",
        reproductions: 1,
        reproductionCaseIds: ["case_0004"],
        status: "needs-human",
        summary: "No receipt after restart.",
      }),
    ],
    candidates: [
      makeCandidate("cand_20261221T130000Z_cccc01", findingId),
      makeCandidate("cand_20261221T131000Z_dddd02", rejectedFinding, {
        state: "rejected",
        attempt: 2,
        branch: "encore/fix-2",
        candidateSha: null,
        patchHash: null,
        patchPath: null,
        policyViolations: ["edited protected path src/payments.ts"],
        regressionTest: { path: null, failsOnBaseline: null, passesOnCandidate: null },
        verification: [],
        gate: null,
        limitations: ["Touched a file outside the editable paths"],
      }),
    ],
    events: [
      makeEvent(1),
      makeEvent(2, { status: "crashed" }),
      makeEvent(3, { status: "resumed", at: "2026-12-21T12:30:00Z", elapsedMs: 3000 }),
    ],
    capabilities: [
      { name: "sonarqube", status: "unavailable", detail: "No token configured", fix: "Set SONAR_TOKEN in .env" },
      { name: "docker", status: "ready", detail: "ok", fix: null },
    ],
    checkpoints: [
      { generation: 1, at: "2026-12-21T12:10:00Z", digest: DIGEST_A, step: "cases" },
      { generation: 2, at: "2026-12-21T12:20:00Z", digest: "not-a-digest", step: "repair" },
    ],
    counters: { modelCalls: 42, resumes: 1, reusedOperations: 5 },
  });
}

export function partialSnapshot(): RunSnapshot {
  return base({
    run: makeRun({ status: "running", endedAt: null }),
    cases: [makeCase(1, "passed"), makeCase(2, "exercising")],
    observations: [makeObservation(1, "pass")],
    events: [makeEvent(1, { elapsedMs: 1500 }), makeEvent(2, { elapsedMs: 9000 })],
    counters: { modelCalls: 3, resumes: 0, reusedOperations: 0 },
  });
}

export function fixtureSnapshot(): RunSnapshot {
  const s = allClearSnapshot();
  s.events = [...s.events, makeEvent(3, { fixture: true, elapsedMs: 777 })];
  return s;
}
