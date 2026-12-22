/**
 * DEVELOPMENT FIXTURE ONLY. Synthetic data for the dashboard and its tests.
 * Nothing here is a real run; every event keeps `fixture: true`.
 */
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  Candidate,
  Capability,
  CaseRecord,
  EventRecord,
  Finding,
  Observation,
  ReportRecord,
  RunRecord,
  SCHEMA_VERSION,
  ATTRIBUTION,
} from "@encore/contracts";
import type { ApiFindingResponse, ApiRunResponse } from "@encore/contracts";

const SAMPLE_URL = new URL("../../../packages/contracts/fixtures/sample-events.json", import.meta.url);

export const FIXTURE_RUN_ID = "run_20261221T120000Z_fixture";
export const EMPTY_RUN_ID = "run_20261221T130000Z_fixtureempty";
export const FIXTURE_CASE_ID = "case_20261221T120001Z_fx0001";
export const FIXTURE_FINDING_ID = "fnd_20261221T120025Z_fx0001";
export const FIXTURE_CANDIDATE_ID = "cand_20261221T120100Z_fx0001";
export const PATCH_PATH = "repairs/cand_20261221T120100Z_fx0001/patch.diff";

const BASE_SHA = "0123456789abcdef0123456789abcdef01234567";
const digest = (s: string): string => `sha256:${createHash("sha256").update(s).digest("hex")}`;
const meta = (runId: string, at: string) => ({ schemaVersion: SCHEMA_VERSION, runId, at, correlationId: "fixture" });

export const PATCH_TEXT = `diff --git a/examples/checkout/src/worker.ts b/examples/checkout/src/worker.ts
--- a/examples/checkout/src/worker.ts
+++ b/examples/checkout/src/worker.ts
@@ -41,7 +41,10 @@ export async function processOrder(job: OrderJob) {
-  const charge = await provider.charge({ amount: job.amountPaise });
+  const charge = await provider.charge({
+    amount: job.amountPaise,
+    idempotencyKey: \`order-\${job.orderId}\`,
+  });
   await db.insertOrder(job.orderId, charge.id);
   await sendReceipt(job.orderId);
`;

const REPORT_MD = `# Encore morning report (FIXTURE DATA - not a real run)

Synthetic fixture run ${FIXTURE_RUN_ID}: 1 case, 1 reproduced defect, 1 repair waiting on quality.
`;

const REPORT_HTML = `<!doctype html><title>Encore fixture report</title><p>FIXTURE DATA - not a real run.</p>
`;

export interface FixtureState {
  readonly runs: RunRecord[];
  eventsOf(runId: string): EventRecord[];
  runDetail(runId: string): ApiRunResponse | null;
  finding(runId: string, findingId: string): ApiFindingResponse | null;
  report(runId: string): ReportRecord | null;
  artifact(runId: string, relPath: string): string | null;
  hasRun(runId: string): boolean;
  /** Append the next synthetic event (seq = last + 1) to the fixture run and return it. */
  append(input?: { action?: string; actor?: string; status?: string; detail?: Record<string, string> }): EventRecord;
  reset(): void;
}

function loadSampleEvents(): EventRecord[] {
  const raw = JSON.parse(readFileSync(SAMPLE_URL, "utf8")) as { runId: string; events: unknown[] };
  if (raw.runId !== FIXTURE_RUN_ID) throw new Error(`fixture run id changed: ${raw.runId}`);
  return raw.events.map((e) => {
    const ev = EventRecord.parse(e);
    if (!ev.fixture) throw new Error(`fixture event ${ev.seq} is not marked fixture:true`);
    // Link the reproduction and repair events to the finding so the finding timeline is non-empty.
    if (ev.action === "case.reproduced") return EventRecord.parse({ ...ev, findingId: FIXTURE_FINDING_ID });
    if (ev.action === "repair.proposed")
      return EventRecord.parse({ ...ev, findingId: FIXTURE_FINDING_ID, candidateId: FIXTURE_CANDIDATE_ID });
    return ev;
  });
}

export function createFixtureState(): FixtureState {
  const sample = loadSampleEvents();
  let events: EventRecord[] = sample.map((e) => ({ ...e }));
  const startMs = Date.parse("2026-12-21T12:00:00.000Z");

  const run = RunRecord.parse({
    ...meta(FIXTURE_RUN_ID, "2026-12-21T12:00:00.000Z"),
    baseSha: BASE_SHA,
    manifestDigest: digest("fixture-manifest"),
    target: "checkout",
    profile: "smoke",
    seed: 42,
    startedAt: "2026-12-21T12:00:00.000Z",
    deadline: null,
    endedAt: "2026-12-21T12:00:45.000Z",
    modelProfile: "fixture",
    qualifying: false,
    limits: { maxCases: 1, modelCallBudget: 0, modelCallTimeoutS: 30 },
    status: "completed",
    omegaRunIds: [],
    leaseGeneration: 1,
  });

  const emptyRun = RunRecord.parse({
    ...run,
    ...meta(EMPTY_RUN_ID, "2026-12-21T13:00:00.000Z"),
    startedAt: "2026-12-21T13:00:00.000Z",
    endedAt: null,
    status: "running",
  });

  const caseRecord = CaseRecord.parse({
    ...meta(FIXTURE_RUN_ID, "2026-12-21T12:00:05.000Z"),
    caseId: FIXTURE_CASE_ID,
    target: "checkout",
    workflow: "checkout",
    phase: "reproduced",
    revision: "baseline",
    candidateId: FIXTURE_CANDIDATE_ID,
    seed: 42,
    hook: "H2",
    interruptions: 1,
    deliveryPattern: "single",
    providerDelayMs: 0,
    inputs: [
      {
        orderId: "A",
        customerId: "cust_fx0001",
        amountPaise: 50000,
        currency: "INR",
        paymentToken: "tok_ok",
        recipient: "buyer-a@example.test",
      },
      {
        orderId: "B",
        customerId: "cust_fx0002",
        amountPaise: 25000,
        currency: "INR",
        paymentToken: "tok_ok",
        recipient: "buyer-b@example.test",
      },
    ],
    expectedInvariants: ["one-charge-per-order"],
    sourceSha: BASE_SHA,
    reason: "Charge commits before the order write; a stop there leaves a charge without an order.",
    sourceRefs: [],
    transitions: [],
    attempt: 1,
  });

  const counts = (orderId: string, charges: number) => ({
    orderId,
    charges,
    successfulCharges: charges,
    orders: 1,
    receipts: 1,
    attempts: charges,
  });

  const baselineObs = Observation.parse({
    ...meta(FIXTURE_RUN_ID, "2026-12-21T12:00:25.000Z"),
    caseId: FIXTURE_CASE_ID,
    attempt: 1,
    kind: "exercise",
    revision: "baseline",
    sourceSha: BASE_SHA,
    workerIdentity: "fixture-worker",
    barrierEvents: [{ hook: "H2", at: "2026-12-21T12:00:15.000Z", workerPid: 4242, exitObserved: true }],
    hookReached: true,
    persistedRowIds: { charges: ["ch_1", "ch_2"], orders: ["ord_1"], receipts: ["rc_1"], attempts: ["att_1", "att_2"] },
    counts: [counts("A", 2)],
    invariants: [{ invariant: "one-charge-per-order", orderId: "A", ok: false, expected: "1 charge", observed: "2 charges" }],
    finalJobStates: [{ orderId: "A", jobId: "job_fx1", state: "completed" }],
    elapsedMs: 4200,
    artifactHashes: {},
    verdict: "fail",
    verdictReason: "Order A was charged twice after the worker stopped at H2.",
    serviceVersions: {},
  });

  const candidateObs = Observation.parse({
    ...meta(FIXTURE_RUN_ID, "2026-12-21T12:00:55.000Z"),
    caseId: FIXTURE_CASE_ID,
    attempt: 1,
    kind: "replay",
    revision: "candidate",
    sourceSha: BASE_SHA,
    workerIdentity: "fixture-worker",
    barrierEvents: [{ hook: "H2", at: "2026-12-21T12:00:50.000Z", workerPid: 4343, exitObserved: true }],
    hookReached: true,
    persistedRowIds: {
      charges: ["ch_11", "ch_12"],
      orders: ["ord_11", "ord_12"],
      receipts: ["rc_11", "rc_12"],
      attempts: ["att_11", "att_12"],
    },
    counts: [counts("A", 1), counts("B", 1)],
    invariants: [
      { invariant: "one-charge-per-order", orderId: "A", ok: true, expected: "1 charge", observed: "1 charge" },
      { invariant: "one-charge-per-order", orderId: "B", ok: true, expected: "1 charge", observed: "1 charge" },
    ],
    finalJobStates: [
      { orderId: "A", jobId: "job_fx11", state: "completed" },
      { orderId: "B", jobId: "job_fx12", state: "completed" },
    ],
    elapsedMs: 4600,
    artifactHashes: {},
    verdict: "pass",
    verdictReason: "Both orders were charged exactly once.",
    serviceVersions: {},
  });

  const finding = Finding.parse({
    ...meta(FIXTURE_RUN_ID, "2026-12-21T12:00:25.000Z"),
    findingId: FIXTURE_FINDING_ID,
    fingerprint: "checkout:h2:one-charge-per-order:single",
    caseId: FIXTURE_CASE_ID,
    controlResult: "pass",
    violatedInvariants: ["one-charge-per-order"],
    hook: "H2",
    reproductions: 1,
    reproductionCaseIds: [FIXTURE_CASE_ID],
    evidencePaths: [`cases/${FIXTURE_CASE_ID}/observation-exercise-1.json`],
    replayCommand: `npm run encore -- replay --run ${FIXTURE_RUN_ID} --case ${FIXTURE_CASE_ID} --revision baseline`,
    summary: "A worker stopped after the provider charge and before the order commit charges the customer twice on retry.",
    businessImpact: "Fixture only: a customer could be charged twice for one order.",
    status: "repair-proposed",
  });

  const candidate = Candidate.parse({
    ...meta(FIXTURE_RUN_ID, "2026-12-21T12:01:00.000Z"),
    candidateId: FIXTURE_CANDIDATE_ID,
    findingId: FIXTURE_FINDING_ID,
    attempt: 1,
    state: "quality_pending",
    transitions: [],
    parentSha: BASE_SHA,
    candidateSha: null,
    branch: null,
    patchHash: digest(PATCH_TEXT),
    patchPath: PATCH_PATH,
    changedFiles: ["examples/checkout/src/worker.ts"],
    linesChanged: 5,
    editor: {
      tool: "tirion",
      sessionId: null,
      exitCode: 0,
      outcome: "fixture",
      durationMs: 1200,
      summary: "Fixture repair: add a provider idempotency key.",
    },
    policyViolations: [],
    regressionTest: { path: "examples/checkout/test/idempotent-charge.test.ts", failsOnBaseline: true, passesOnCandidate: true },
    verification: [{ caseId: FIXTURE_CASE_ID, verdict: "pass" }],
    gate: {
      status: "unavailable",
      revision: null,
      projectKey: null,
      branch: null,
      pullRequest: null,
      analysisId: null,
      url: null,
      conditions: [],
      issues: [],
      checkedAt: "2026-12-21T12:01:00.000Z",
      detail: "SonarQube is not configured for this fixture",
    },
    gateHistory: [],
    prUrl: null,
    limitations: [],
    recommendedAction: "Review the patch; the quality gate has not run.",
  });

  const capabilities = [
    Capability.parse({
      name: "sonarqube",
      status: "unavailable",
      detail: "SonarQube is not configured for this fixture",
      fix: "Set SONAR_TOKEN and SONAR_PROJECT_KEY.",
    }),
    Capability.parse({ name: "tirion", status: "ready", detail: "Fixture: no real Tirion call is made", fix: null }),
  ];

  const observations = [baselineObs, candidateObs];
  const artifacts = new Map<string, string>([
    [PATCH_PATH, PATCH_TEXT],
    ["report.md", REPORT_MD],
    ["report.html", REPORT_HTML],
    [`cases/${FIXTURE_CASE_ID}/observation-exercise-1.json`, `${JSON.stringify(baselineObs, null, 2)}\n`],
  ]);

  const buildReport = (): ReportRecord =>
    ReportRecord.parse({
      ...meta(FIXTURE_RUN_ID, "2026-12-21T12:00:45.000Z"),
      partial: false,
      title: "Encore morning report (FIXTURE DATA)",
      headline: "Fixture: 1 case finished, 1 defect reproduced, 0 repairs verified.",
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      activeIntervalMs: 45000,
      sourceSha: BASE_SHA,
      modelProfile: "fixture",
      qualifying: false,
      totals: {
        casesPlanned: 1,
        casesFinished: 1,
        casesReproduced: 1,
        casesPassed: 0,
        casesInconclusive: 0,
        casesBlocked: 0,
        failedAttempts: 0,
        distinctFindings: 1,
        verifiedRepairs: 0,
        rejectedRepairs: 0,
        unresolvedFailures: 1,
        modelCalls: 0,
        checkpoints: 3,
        resumes: 1,
        reusedOperations: 4,
      },
      findings: [finding],
      candidates: [candidate],
      capabilities,
      qualityEvidence: candidate.gate ? [candidate.gate] : [],
      nextActions: ["Review the fixture patch."],
      attribution: ATTRIBUTION,
      evidence: [{ label: "Baseline exercise", path: `cases/${FIXTURE_CASE_ID}/observation-exercise-1.json`, digest: null }],
    });
  const report = buildReport();

  return {
    runs: [run, emptyRun],
    hasRun: (id) => id === FIXTURE_RUN_ID || id === EMPTY_RUN_ID,
    eventsOf: (id) => (id === FIXTURE_RUN_ID ? events : []),
    runDetail(id) {
      if (id === EMPTY_RUN_ID) return { run: emptyRun, cases: [], findings: [], candidates: [], capabilities, lastSeq: 0 };
      if (id !== FIXTURE_RUN_ID) return null;
      return {
        run,
        cases: [caseRecord],
        findings: [finding],
        candidates: [candidate],
        capabilities,
        lastSeq: events[events.length - 1]?.seq ?? 0,
      };
    },
    finding(id, findingId) {
      if (id !== FIXTURE_RUN_ID || findingId !== FIXTURE_FINDING_ID) return null;
      return { finding, observations, candidates: [candidate], timeline: events.filter((e) => e.findingId === findingId) };
    },
    report: (id) => (id === FIXTURE_RUN_ID ? report : null),
    artifact: (id, rel) => (id === FIXTURE_RUN_ID ? (artifacts.get(rel) ?? null) : null),
    append(input: { action?: string; actor?: string; status?: string; detail?: Record<string, string> } = {}) {
      const last = events[events.length - 1];
      const seq = (last?.seq ?? 0) + 1;
      const elapsedMs = (last?.elapsedMs ?? 0) + 5000;
      const ev = EventRecord.parse({
        schemaVersion: SCHEMA_VERSION,
        runId: FIXTURE_RUN_ID,
        seq,
        at: new Date(startMs + elapsedMs).toISOString(),
        elapsedMs,
        actor: input.actor ?? "examiner",
        action: input.action ?? "fixture.tick",
        status: input.status ?? "info",
        caseId: null,
        findingId: null,
        candidateId: null,
        correlationId: "fixture",
        detail: input.detail ?? { synthetic: true, note: `synthetic fixture event ${seq}` },
        fixture: true,
      });
      events = [...events, ev];
      return ev;
    },
    reset() {
      events = sample.map((e) => ({ ...e }));
    },
  };
}
