import type { Capability, Hook } from "@encore/contracts";
import { ExaminerDecision, MaintainerDecision, ScoutDecision } from "@encore/contracts";
import type { z } from "zod";

export type Role = "scout" | "examiner" | "maintainer";
export const ROLES: readonly Role[] = ["scout", "examiner", "maintainer"];

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

export interface RoleDecisionMap {
  scout: ScoutDecision;
  examiner: ExaminerDecision;
  maintainer: MaintainerDecision;
}
export type RoleDecision<R extends Role = Role> = RoleDecisionMap[R];

/** Strict schemas: unknown keys (for example an injected "command") are rejected. */
export const ROLE_SCHEMAS: { [R in Role]: z.ZodType<RoleDecisionMap[R]> } = {
  scout: ScoutDecision,
  examiner: ExaminerDecision,
  maintainer: MaintainerDecision,
};

/** Injected model-call budget (the persisted counter lives in @encore/state; this package never imports it). */
export interface CallBudget {
  /** Consume one model call. Returns false when the budget is exhausted. */
  tryConsume(): boolean;
  remaining(): number;
}

export type AgentEventKind = "model.invalid" | "model.failed" | "model.fallback";
export interface AgentEvent {
  kind: AgentEventKind;
  role: Role;
  attempt?: number;
  reason: string;
}

export type DecidedBy = "model" | "policy";

export interface Envelope<D = unknown> {
  decidedBy: DecidedBy;
  decision: D;
  fallbackReason: string | null;
  modelCalls: number;
}

export type { Capability, Hook };

/** Raised by model providers for any failed model call (timeout, non-zero exit, is_error, bad output). */
export class ModelCallError extends Error {
  override name = "ModelCallError";
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}

/** Raised when a source read is refused. */
export class SourceAccessError extends Error {
  override name = "SourceAccessError";
  constructor(message: string) {
    super(message);
  }
}
