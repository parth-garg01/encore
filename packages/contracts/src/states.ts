import { z } from "zod";

/** Case execution states (PRD section 5, state transitions). */
export const CaseState = z.enum(["planned", "control", "exercising", "checking", "passed", "reproduced", "inconclusive", "blocked"]);
export type CaseState = z.infer<typeof CaseState>;

/** Repair states, tracked separately from case execution. */
export const RepairState = z.enum(["proposed", "editing", "replaying", "quality_pending", "ready_for_review", "rejected", "needs_human"]);
export type RepairState = z.infer<typeof RepairState>;

export const CASE_TRANSITIONS: Readonly<Record<CaseState, readonly CaseState[]>> = {
  planned: ["control", "blocked"],
  control: ["exercising", "blocked", "inconclusive"],
  exercising: ["checking", "inconclusive", "blocked"],
  checking: ["passed", "reproduced", "inconclusive", "blocked"],
  passed: [],
  reproduced: [],
  inconclusive: [],
  blocked: [],
};

/**
 * Repair transitions. A failed replay or gate may return to `editing` once more
 * (bounded by MAX_REPAIR_ATTEMPTS, enforced by `assertRepairTransition`).
 */
export const REPAIR_TRANSITIONS: Readonly<Record<RepairState, readonly RepairState[]>> = {
  proposed: ["editing", "rejected", "needs_human"],
  editing: ["replaying", "rejected", "needs_human"],
  replaying: ["quality_pending", "editing", "rejected", "needs_human"],
  quality_pending: ["ready_for_review", "editing", "rejected", "needs_human"],
  ready_for_review: [],
  rejected: [],
  needs_human: [],
};

export const MAX_REPAIR_ATTEMPTS = 2;

export const TERMINAL_CASE_STATES: readonly CaseState[] = ["passed", "reproduced", "inconclusive", "blocked"];
export const TERMINAL_REPAIR_STATES: readonly RepairState[] = ["ready_for_review", "rejected", "needs_human"];

export class TransitionError extends Error {
  override name = "TransitionError";
}

export function assertCaseTransition(from: CaseState, to: CaseState): void {
  if (!CASE_TRANSITIONS[from].includes(to)) throw new TransitionError(`illegal case transition ${from} -> ${to}`);
}

/**
 * `attempt` is the attempt number the repair is currently on (1-based).
 * Going back to `editing` starts attempt + 1, which may not exceed MAX_REPAIR_ATTEMPTS.
 */
export function assertRepairTransition(from: RepairState, to: RepairState, attempt: number): void {
  if (!REPAIR_TRANSITIONS[from].includes(to)) throw new TransitionError(`illegal repair transition ${from} -> ${to}`);
  if (to === "editing" && from !== "proposed" && attempt + 1 > MAX_REPAIR_ATTEMPTS) {
    throw new TransitionError(`repair attempt budget exhausted (${MAX_REPAIR_ATTEMPTS}); route to needs_human`);
  }
}

/** Every recorded transition carries its reason and attempt number. */
export const Transition = z.object({
  from: z.string().nullable(),
  to: z.string(),
  reason: z.string().min(1).max(500),
  attempt: z.number().int().min(1),
  at: z.string(),
});
export type Transition = z.infer<typeof Transition>;
