import { canonicalJson } from "@encore/contracts";
import type { ModelProvider, ModelRequest } from "@future-agi/omega-core";
import { z } from "zod";
import { extractJson } from "../json.ts";
import { policyDecide } from "../policy.ts";
import { readContext } from "../prompts.ts";
import { ModelCallError, ROLE_SCHEMAS, isRole } from "../types.ts";
import type { AgentEvent, CallBudget, DecidedBy, Envelope, Role, RoleDecision } from "../types.ts";
import { contentText, userPrompt } from "./messages.ts";

export interface GuardedProviderConfig {
  id: string;
  /** The real model, or null for the policy profile. */
  inner: ModelProvider | null;
  budget: CallBudget;
  timeoutMs: number;
  onEvent?: (event: AgentEvent) => void;
  /** Wait for `ms`, resolving early when `signal` aborts. Defaults to a real timer; tests inject a fake. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Delay before transient retry number `retry` (1 = first retry). Defaults to 5 s, 15 s, 45 s, 60 s with jitter, capped at 60 s. */
  backoffMs?: (retry: number) => number;
}

/** Total attempts for a transient provider failure (network, 5xx, overloaded, timeout). */
const MAX_TRANSIENT_ATTEMPTS = 5;
/** Total attempts for invalid model output. */
const MAX_INVALID_ATTEMPTS = 2;
// About two minutes of waiting in total: a short network or provider outage must not void a long run.
const BACKOFF_SCHEDULE_MS = [5000, 15000, 45000, 60000];
const BACKOFF_CAP_MS = 60_000;

/** Default backoff: the schedule with +-20% jitter, never above the cap. */
export function defaultBackoffMs(retry: number): number {
  const base = BACKOFF_SCHEDULE_MS[Math.min(Math.max(retry, 1), BACKOFF_SCHEDULE_MS.length) - 1] ?? BACKOFF_CAP_MS;
  const jittered = base * (0.8 + Math.random() * 0.4);
  return Math.min(BACKOFF_CAP_MS, Math.round(jittered));
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Short-lived throttling that says so: it clears after a delay, so it is retried. Checked before the quota pattern. */
const TEMPORARY_PATTERN = /temporarily limiting|not your usage limit/i;
/**
 * A plan or billing limit that will not clear within a retry window (hours). Bare words such as "reset" or "rate limit"
 * are deliberately absent: "connection reset by peer" and a short 429 are transient.
 */
const QUOTA_PATTERN =
  /hit your .{0,30}limit|usage limit reached|(?:session|weekly|daily|5-hour|five-hour) limit|credit balance|billing|quota/i;

/** Classify a failed model call. Provider and network failures, timeouts, 5xx, 429 and 529 are transient; plan limits are quota. */
export function classifyCallFailure(message: string): "transient" | "quota" {
  if (TEMPORARY_PATTERN.test(message)) return "transient";
  return QUOTA_PATTERN.test(message) ? "quota" : "transient";
}

/**
 * Every role call goes through here. The model gets a bounded number of tries under the call budget; its output must
 * be JSON that passes the role's strict schema. Anything else yields the deterministic policy decision, labelled as such.
 * The model's result is never invented or repaired.
 */
export function createGuardedProvider(config: GuardedProviderConfig): ModelProvider {
  const emit = (event: AgentEvent): void => {
    try {
      config.onEvent?.(event);
    } catch {
      // an event listener must never break a role call
    }
  };

  return {
    id: config.id,
    supports: ["text"],
    async generate(request: ModelRequest) {
      const role = request.agent.id;
      if (!isRole(role)) throw new Error(`guarded provider: unknown role ${JSON.stringify(role)}`);
      const envelope = await decide(role, request, config, emit);
      return { content: canonicalJson(envelope) };
    },
  };
}

async function decide(
  role: Role,
  request: ModelRequest,
  config: GuardedProviderConfig,
  emit: (event: AgentEvent) => void,
): Promise<Envelope> {
  const policy = (fallbackReason: string | null, modelCalls: number): Envelope => ({
    decidedBy: "policy",
    decision: policyDecide(role, readContext(userPrompt(request.messages))),
    fallbackReason,
    modelCalls,
  });

  if (config.inner === null) return policy(null, 0);

  const sleep = config.sleep ?? defaultSleep;
  const backoffMs = config.backoffMs ?? defaultBackoffMs;
  const failures = { transient: 0, invalid: 0 };
  let modelCalls = 0;
  let reason: string;
  for (let attempt = 1; ; attempt += 1) {
    if (request.signal?.aborted) throw new ModelCallError("aborted");
    if (!config.budget.tryConsume()) {
      reason = "budget-exhausted";
      break;
    }
    modelCalls += 1;
    let text: string;
    try {
      text = await callInner(config.inner, request, config.timeoutMs);
    } catch (err) {
      if (request.signal?.aborted) throw new ModelCallError("aborted", { cause: err });
      const message = err instanceof Error ? err.message : String(err);
      const kind = classifyCallFailure(message);
      const detail = message.slice(0, 300);
      if (kind === "quota") {
        emit({ kind: "model.failed", role, attempt, reason: `quota: ${detail}` });
        reason = "quota";
        break;
      }
      failures.transient += 1;
      reason = `transient: ${detail}`;
      emit({ kind: "model.failed", role, attempt, reason });
      if (failures.transient >= MAX_TRANSIENT_ATTEMPTS) break;
      // Do not wait for a retry the budget cannot pay for.
      if (config.budget.remaining() <= 0) {
        reason = "budget-exhausted";
        break;
      }
      await sleep(backoffMs(failures.transient), request.signal);
      continue;
    }
    const parsed = parseDecision(role, text);
    if (parsed.ok) {
      return { decidedBy: "model", decision: parsed.decision, fallbackReason: null, modelCalls };
    }
    failures.invalid += 1;
    reason = "invalid-output";
    emit({ kind: "model.invalid", role, attempt, reason: parsed.error });
    if (failures.invalid >= MAX_INVALID_ATTEMPTS) break;
  }
  emit({ kind: "model.fallback", role, reason });
  return policy(reason, modelCalls);
}

function parseDecision(role: Role, text: string): { ok: true; decision: RoleDecision } | { ok: false; error: string } {
  let json: unknown;
  try {
    json = extractJson(text);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  const result = ROLE_SCHEMAS[role].safeParse(json);
  if (result.success) return { ok: true, decision: result.data };
  return {
    ok: false,
    error: result.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ")
      .slice(0, 400),
  };
}

async function callInner(inner: ModelProvider, request: ModelRequest, timeoutMs: number): Promise<string> {
  const controller = new AbortController();
  const parent = request.signal;
  const onParentAbort = (): void => controller.abort(parent?.reason);
  parent?.addEventListener("abort", onParentAbort, { once: true });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new ModelCallError("timeout"));
    }, timeoutMs);
  });
  try {
    const response = await Promise.race([inner.generate({ ...request, signal: controller.signal }), timeout]);
    return contentText(response.content);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    parent?.removeEventListener("abort", onParentAbort);
  }
}

// ---------------------------------------------------------------------------
// Envelope validation
// ---------------------------------------------------------------------------

const EnvelopeShape = z.strictObject({
  decidedBy: z.enum(["model", "policy"]),
  decision: z.unknown(),
  fallbackReason: z.string().nullable(),
  modelCalls: z.number().int().min(0),
});

/** Validate an envelope produced by the guarded provider, including its decision for the role. Throws on any mismatch. */
export function parseEnvelope<R extends Role>(role: R, content: unknown): Envelope<RoleDecision<R>> {
  const raw: unknown = typeof content === "string" ? JSON.parse(content) : content;
  const envelope = EnvelopeShape.parse(raw);
  const decision = ROLE_SCHEMAS[role].parse(envelope.decision) as RoleDecision<R>;
  const decidedBy: DecidedBy = envelope.decidedBy;
  return { decidedBy, decision, fallbackReason: envelope.fallbackReason, modelCalls: envelope.modelCalls };
}
