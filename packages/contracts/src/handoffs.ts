import { z } from "zod";
import { CandidateId, CaseId, DeliveryPattern, FindingId, Hook, Meta } from "./common.ts";
import { Invariant, OrderInput } from "./records.ts";

/**
 * Handoffs between the three Omega runtime roles. These are the *validated*
 * outputs; a model's raw answer is parsed with `.strict()` schemas so unknown
 * keys (for example an injected "command" field) are rejected rather than
 * silently carried along. Deterministic code, never the model, decides pass/fail.
 */

/** What the Scout model is asked to return. Small, so a bounded model call can fill it. */
export const ScoutDecision = z.strictObject({
  hook: Hook.nullable(),
  deliveryPattern: DeliveryPattern,
  interruptions: z.number().int().min(0).max(2),
  orderCount: z.number().int().min(1).max(3),
  includeTwinOrder: z.boolean(),
  includeDeclined: z.boolean(),
  providerDelayMs: z.number().int().min(0).max(2000),
  reason: z.string().min(1).max(600),
  sourceRefs: z.array(z.string().max(200)).max(8),
});
export type ScoutDecision = z.infer<typeof ScoutDecision>;

/** Scout → Examiner: validated experiment plan. */
export const ExperimentPlan = Meta.extend({
  caseId: CaseId,
  scenarioId: z.string().regex(/^[a-z0-9:_-]{3,120}$/),
  reason: z.string().min(1).max(2000),
  sourceRefs: z.array(z.string().max(300)),
  seed: z.number().int().min(0),
  hook: Hook.nullable(),
  interruptions: z.number().int().min(0).max(3),
  deliveryPattern: DeliveryPattern,
  providerDelayMs: z.number().int().min(0).max(5000),
  inputs: z.array(OrderInput).min(1).max(20),
  invariants: z.array(Invariant).min(1),
  budget: z.object({ maxWallMs: z.number().int().positive(), maxModelCalls: z.number().int().min(0) }),
  decidedBy: z.enum(["model", "policy"]),
  revision: z.enum(["baseline", "candidate"]),
  candidateId: CandidateId.nullable(),
});
export type ExperimentPlan = z.infer<typeof ExperimentPlan>;

/** What the Examiner model is asked to return after deterministic checks ran. */
export const ExaminerDecision = z.strictObject({
  summary: z.string().min(1).max(800),
  /** Model may propose narrowing, e.g. dropping the twin order; the lab still re-runs it. */
  minimizeTo: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)).max(5),
  suspectedCause: z.string().max(600),
  businessImpact: z.string().max(400),
});
export type ExaminerDecision = z.infer<typeof ExaminerDecision>;

/** Examiner → Maintainer: evidence bundle. `verdict` comes from deterministic checks only. */
export const EvidenceBundle = Meta.extend({
  caseId: CaseId,
  findingId: FindingId.nullable(),
  verdict: z.enum(["pass", "reproduced", "inconclusive", "blocked"]),
  verdictReason: z.string().max(1000),
  controlVerdict: z.enum(["pass", "fail", "inconclusive", "blocked", "not-run"]),
  reproductions: z.number().int().min(0),
  observed: z.array(z.object({ orderId: z.string(), charges: z.number().int(), orders: z.number().int(), receipts: z.number().int() })),
  expected: z.array(z.object({ orderId: z.string(), charges: z.number().int(), orders: z.number().int(), receipts: z.number().int() })),
  violated: z.array(Invariant),
  replayRecipe: z.string().max(500),
  logPaths: z.array(z.string().max(300)),
  analysis: ExaminerDecision.nullable(),
  decidedBy: z.enum(["model", "policy"]),
});
export type EvidenceBundle = z.infer<typeof EvidenceBundle>;

export const RepairStrategy = z.enum([
  "provider-idempotency-key",
  "order-unique-constraint",
  "receipt-dedup-key",
  "reconcile-uncertain-charge",
  "needs-human",
]);
export type RepairStrategy = z.infer<typeof RepairStrategy>;

/** What the Maintainer model is asked to return. */
export const MaintainerDecision = z.strictObject({
  strategy: RepairStrategy,
  rationale: z.string().min(1).max(800),
  filesToTouch: z.array(z.string().regex(/^[A-Za-z0-9_./-]{1,200}$/)).max(10),
  regressionTestIdea: z.string().max(600),
  risks: z.array(z.string().max(300)).max(6),
});
export type MaintainerDecision = z.infer<typeof MaintainerDecision>;

/** Maintainer → human: the review package summary for one candidate. */
export const ReviewPackage = Meta.extend({
  findingId: FindingId,
  candidateId: CandidateId,
  decision: MaintainerDecision,
  decidedBy: z.enum(["model", "policy"]),
  recommendedHumanAction: z.string().max(500),
});
export type ReviewPackage = z.infer<typeof ReviewPackage>;
