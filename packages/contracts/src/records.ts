import { z } from "zod";
import {
  CandidateId,
  CaseId,
  DeliveryPattern,
  Digest,
  FindingId,
  GenericId,
  Hook,
  IsoUtc,
  Meta,
  Revision,
  RunId,
  Sha,
  Actor,
} from "./common.ts";
import { CaseState, RepairState, Transition } from "./states.ts";

// ---------------------------------------------------------------------------
// Domain input for the checkout target
// ---------------------------------------------------------------------------

/** Synthetic order. Amount is integer paise; 50000 paise is the ₹500 acceptance example. */
export const OrderInput = z.object({
  orderId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  customerId: z.string().regex(/^cust_[A-Za-z0-9_-]{1,60}$/),
  amountPaise: z.number().int().positive().max(10_000_000),
  currency: z.string().regex(/^[A-Z]{3}$/),
  /** Synthetic card token; "tok_decline" makes the mock provider decline. */
  paymentToken: z.enum(["tok_ok", "tok_decline"]).default("tok_ok"),
  recipient: z.string().regex(/^[a-z0-9._-]+@example\.test$/),
});
export type OrderInput = z.infer<typeof OrderInput>;

export const Invariant = z.enum([
  "one-charge-per-order",
  "one-order-per-order",
  "one-receipt-per-order",
  "effects-match-input",
  "no-orphan-effects",
  "jobs-terminal",
  "declined-has-no-effects",
  "conflicting-reuse-rejected",
]);
export type Invariant = z.infer<typeof Invariant>;

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

export const RunStatus = z.enum(["starting", "running", "paused", "crashed", "resumed", "completed", "failed", "stopped"]);
export type RunStatus = z.infer<typeof RunStatus>;

export const Profile = z.enum(["smoke", "standard", "overnight", "drill"]);
export type Profile = z.infer<typeof Profile>;

export const RunLimits = z.object({
  maxCases: z.number().int().positive(),
  maxWaitingCases: z.number().int().positive().default(8),
  maxActiveLabs: z.number().int().min(1).max(2).default(2),
  modelCallBudget: z.number().int().min(0),
  modelCallTimeoutS: z.number().int().positive(),
  maxRepairAttempts: z.number().int().min(1).max(2).default(2),
  /** Findings that get a repair. Later ones stay open. No limit when absent. */
  maxRepairs: z.number().int().min(0).optional(),
  durationMs: z.number().int().positive().optional(),
  batchIntervalMs: z.number().int().positive().optional(),
});
export type RunLimits = z.infer<typeof RunLimits>;

export const RunRecord = Meta.extend({
  baseSha: Sha,
  manifestDigest: Digest,
  target: z.string().min(1).max(64),
  profile: Profile,
  seed: z.number().int().min(0),
  startedAt: IsoUtc,
  deadline: IsoUtc.nullable(),
  endedAt: IsoUtc.nullable(),
  modelProfile: z.string().min(1).max(128),
  /** True when every agent decision came from a real model call. Policy-provider runs are not qualifying. */
  qualifying: z.boolean(),
  limits: RunLimits,
  status: RunStatus,
  omegaRunIds: z.array(z.string()).default([]),
  leaseGeneration: z.number().int().min(0).default(0),
});
export type RunRecord = z.infer<typeof RunRecord>;

// ---------------------------------------------------------------------------
// Case
// ---------------------------------------------------------------------------

export const CaseRecord = Meta.extend({
  caseId: CaseId,
  target: z.string().min(1).max(64),
  workflow: z.literal("checkout"),
  phase: CaseState,
  revision: Revision,
  candidateId: CandidateId.nullable().default(null),
  seed: z.number().int().min(0),
  hook: Hook.nullable(),
  /** How many times the worker is stopped at `hook` on the same order (T09 uses 2). */
  interruptions: z.number().int().min(0).max(3).default(1),
  deliveryPattern: DeliveryPattern,
  /** Optional provider response delay in ms to vary timing (not used for fault timing). */
  providerDelayMs: z.number().int().min(0).max(5000).default(0),
  inputs: z.array(OrderInput).min(1).max(20),
  expectedInvariants: z.array(Invariant).min(1),
  sourceSha: Sha,
  reason: z.string().min(1).max(2000),
  sourceRefs: z.array(z.string().max(300)).default([]),
  transitions: z.array(Transition).default([]),
  /** Execution attempt; a fresh reproduction uses a new attempt, a restarted attempt keeps its number. */
  attempt: z.number().int().min(1).default(1),
});
export type CaseRecord = z.infer<typeof CaseRecord>;

// ---------------------------------------------------------------------------
// Observation (what the lab saw, independently of the worker)
// ---------------------------------------------------------------------------

export const EffectCounts = z.object({
  orderId: z.string(),
  charges: z.number().int().min(0),
  successfulCharges: z.number().int().min(0),
  orders: z.number().int().min(0),
  receipts: z.number().int().min(0),
  attempts: z.number().int().min(0),
});
export type EffectCounts = z.infer<typeof EffectCounts>;

export const FinalJobState = z.enum(["completed", "failed", "stalled", "timeout", "waiting", "active", "missing"]);
export type FinalJobState = z.infer<typeof FinalJobState>;

export const InvariantResult = z.object({
  invariant: Invariant,
  orderId: z.string().nullable(),
  ok: z.boolean(),
  expected: z.string().max(500),
  observed: z.string().max(500),
});
export type InvariantResult = z.infer<typeof InvariantResult>;

export const Observation = Meta.extend({
  caseId: CaseId,
  attempt: z.number().int().min(1),
  /** "control" is the no-fault run of the same inputs on a separate clean dataset. */
  kind: z.enum(["control", "exercise", "replay"]),
  revision: Revision,
  sourceSha: Sha,
  workerIdentity: z.string().max(200),
  barrierEvents: z.array(z.object({ hook: Hook, at: IsoUtc, workerPid: z.number().int().nullable(), exitObserved: z.boolean() })),
  hookReached: z.boolean().nullable(),
  persistedRowIds: z.object({
    charges: z.array(z.string()),
    orders: z.array(z.string()),
    receipts: z.array(z.string()),
    attempts: z.array(z.string()),
  }),
  counts: z.array(EffectCounts),
  invariants: z.array(InvariantResult),
  finalJobStates: z.array(z.object({ orderId: z.string(), jobId: z.string(), state: FinalJobState })),
  elapsedMs: z.number().int().min(0),
  artifactHashes: z.record(z.string(), Digest),
  verdict: z.enum(["pass", "fail", "inconclusive", "blocked"]),
  verdictReason: z.string().max(1000),
  serviceVersions: z.record(z.string(), z.string()).default({}),
});
export type Observation = z.infer<typeof Observation>;

// ---------------------------------------------------------------------------
// Finding
// ---------------------------------------------------------------------------

export const Finding = Meta.extend({
  findingId: FindingId,
  /** Stable across cycles: target + hook + violated invariant + delivery pattern. Used for deduplication. */
  fingerprint: z.string().regex(/^[a-z0-9:_-]{8,200}$/),
  caseId: CaseId,
  controlResult: z.enum(["pass", "fail", "not-run"]),
  violatedInvariants: z.array(Invariant).min(1),
  hook: Hook.nullable(),
  reproductions: z.number().int().min(0),
  reproductionCaseIds: z.array(CaseId),
  evidencePaths: z.array(z.string().max(300)),
  replayCommand: z.string().max(500),
  summary: z.string().max(2000),
  businessImpact: z.string().max(1000),
  status: z.enum(["open", "repair-proposed", "repaired", "needs-human"]),
});
export type Finding = z.infer<typeof Finding>;

// ---------------------------------------------------------------------------
// Candidate (a proposed repair revision)
// ---------------------------------------------------------------------------

export const GateStatus = z.enum(["passed", "failed", "pending", "unavailable", "stale", "unverified"]);
export type GateStatus = z.infer<typeof GateStatus>;

export const GateEvidence = z.object({
  status: GateStatus,
  revision: Sha.nullable(),
  projectKey: z.string().nullable(),
  branch: z.string().nullable(),
  pullRequest: z.string().nullable(),
  analysisId: z.string().nullable(),
  url: z.string().nullable(),
  conditions: z
    .array(z.object({ metric: z.string(), status: z.string(), actual: z.string().nullable(), threshold: z.string().nullable() }))
    .default([]),
  issues: z
    .array(
      z.object({
        rule: z.string(),
        severity: z.string(),
        message: z.string().max(500),
        file: z.string().nullable(),
        line: z.number().int().nullable(),
      }),
    )
    .default([]),
  checkedAt: IsoUtc,
  detail: z.string().max(500),
});
export type GateEvidence = z.infer<typeof GateEvidence>;

export const Candidate = Meta.extend({
  candidateId: CandidateId,
  findingId: FindingId,
  attempt: z.number().int().min(1).max(2),
  state: RepairState,
  transitions: z.array(Transition).default([]),
  parentSha: Sha,
  candidateSha: Sha.nullable(),
  branch: z.string().nullable(),
  patchHash: Digest.nullable(),
  patchPath: z.string().nullable(),
  changedFiles: z.array(z.string()),
  linesChanged: z.number().int().min(0),
  editor: z.object({
    tool: z.enum(["tirion", "human"]),
    sessionId: z.string().nullable(),
    exitCode: z.number().int().nullable(),
    outcome: z.string().nullable(),
    durationMs: z.number().int().min(0).nullable(),
    summary: z.string().max(4000).nullable(),
  }),
  policyViolations: z.array(z.string()),
  regressionTest: z.object({
    path: z.string().nullable(),
    failsOnBaseline: z.boolean().nullable(),
    passesOnCandidate: z.boolean().nullable(),
  }),
  verification: z.array(
    z.object({
      caseId: CaseId,
      attempt: z.number().int().min(1).max(2).optional(),
      verdict: z.enum(["pass", "fail", "inconclusive", "blocked"]),
    }),
  ),
  gate: GateEvidence.nullable(),
  gateHistory: z.array(GateEvidence).default([]),
  prUrl: z.string().nullable(),
  limitations: z.array(z.string().max(500)).default([]),
  recommendedAction: z.string().max(500).nullable(),
});
export type Candidate = z.infer<typeof Candidate>;

/**
 * The replay verdicts of the attempt the candidate is on now; earlier entries are history. Records from before entries
 * had an attempt number hold one entry per attempt, in order. An empty result means the attempt was not replayed.
 */
export function finalVerification(c: Pick<Candidate, "attempt" | "verification">): Candidate["verification"] {
  if (c.verification.some((v) => v.attempt !== undefined)) return c.verification.filter((v) => v.attempt === c.attempt);
  return c.verification.slice(c.attempt - 1, c.attempt);
}

/** True when the current attempt was replayed and every one of its replays passed. */
export function finalReplayPassed(c: Pick<Candidate, "attempt" | "verification">): boolean {
  const final = finalVerification(c);
  return final.length > 0 && final.every((v) => v.verdict === "pass");
}

// ---------------------------------------------------------------------------
// Event (append-only stream, one monotonically increasing sequence per run)
// ---------------------------------------------------------------------------

export const EventDetail = z.record(z.string(), z.union([z.string().max(2000), z.number(), z.boolean(), z.null()]));

export const EventRecord = z.object({
  schemaVersion: Meta.shape.schemaVersion,
  runId: RunId,
  seq: z.number().int().min(1),
  at: IsoUtc,
  elapsedMs: z.number().int().min(0),
  actor: Actor,
  action: z.string().regex(/^[a-z][a-z0-9_.-]{1,63}$/),
  status: z.enum(["info", "started", "ok", "failed", "blocked", "skipped", "reused", "crashed", "resumed"]),
  caseId: CaseId.nullable().default(null),
  findingId: FindingId.nullable().default(null),
  candidateId: CandidateId.nullable().default(null),
  correlationId: z.string().max(128),
  detail: EventDetail.default({}),
  /** Development fixtures are marked and excluded from qualifying runs and reports. */
  fixture: z.boolean().default(false),
});
export type EventRecord = z.infer<typeof EventRecord>;

// ---------------------------------------------------------------------------
// Capability status (doctor, T24)
// ---------------------------------------------------------------------------

export const Capability = z.object({
  name: z.string(),
  status: z.enum(["ready", "degraded", "unavailable", "blocked"]),
  detail: z.string().max(500),
  fix: z.string().max(500).nullable(),
});
export type Capability = z.infer<typeof Capability>;

// ---------------------------------------------------------------------------
// Report (morning handover). Totals are derived from persisted records only.
// ---------------------------------------------------------------------------

export const ReportRecord = Meta.extend({
  partial: z.boolean(),
  title: z.string().max(300),
  headline: z.string().max(500),
  startedAt: IsoUtc,
  endedAt: IsoUtc.nullable(),
  activeIntervalMs: z.number().int().min(0),
  sourceSha: Sha,
  modelProfile: z.string(),
  qualifying: z.boolean(),
  totals: z.object({
    casesPlanned: z.number().int().min(0),
    casesFinished: z.number().int().min(0),
    casesReproduced: z.number().int().min(0),
    casesPassed: z.number().int().min(0),
    casesInconclusive: z.number().int().min(0),
    casesBlocked: z.number().int().min(0),
    failedAttempts: z.number().int().min(0),
    distinctFindings: z.number().int().min(0),
    verifiedRepairs: z.number().int().min(0),
    rejectedRepairs: z.number().int().min(0),
    unresolvedFailures: z.number().int().min(0),
    modelCalls: z.number().int().min(0),
    checkpoints: z.number().int().min(0),
    resumes: z.number().int().min(0),
    reusedOperations: z.number().int().min(0),
  }),
  findings: z.array(Finding),
  candidates: z.array(Candidate),
  capabilities: z.array(Capability),
  qualityEvidence: z.array(GateEvidence),
  nextActions: z.array(z.string().max(500)),
  attribution: z.string(),
  evidence: z.array(z.object({ label: z.string(), path: z.string(), digest: Digest.nullable() })),
});
export type ReportRecord = z.infer<typeof ReportRecord>;

export const ATTRIBUTION =
  "Built for WeMakeDevs Night Shift with Sonar's Tirion and SonarQube Cloud, and Future AGI's Omega. Sonar and Future AGI sponsor the hackathon.";

export const ArtifactRef = z.object({ runId: RunId, path: z.string(), digest: Digest });
export { GenericId };
