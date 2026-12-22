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
}

const MAX_ATTEMPTS = 2;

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

  let modelCalls = 0;
  let reason = "invalid-output";
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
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
      reason = message === "timeout" ? "timeout" : `call-failed: ${message.slice(0, 300)}`;
      emit({ kind: "model.failed", role, attempt, reason });
      continue;
    }
    const parsed = parseDecision(role, text);
    if (parsed.ok) {
      return { decidedBy: "model", decision: parsed.decision, fallbackReason: null, modelCalls };
    }
    reason = "invalid-output";
    emit({ kind: "model.invalid", role, attempt, reason: parsed.error });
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
