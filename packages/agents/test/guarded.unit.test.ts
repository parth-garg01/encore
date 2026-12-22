import type { ScoutDecision } from "@encore/contracts";
import type { ModelRequest } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { ModelCallError, buildRolePrompt, createGuardedProvider, parseEnvelope, policyScout } from "../src/index.ts";
import type { AgentEvent, ScoutContext } from "../src/index.ts";
import { budgetOf, scriptedProvider } from "./helpers.ts";

const context: ScoutContext = {
  ordinal: 0,
  seed: 1,
  hooks: ["H0", "H1", "H2"],
  coverage: [],
  sourceRefs: ["src/worker.ts"],
};

function request(role = "scout", signal?: AbortSignal): ModelRequest {
  return {
    agent: { id: role },
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: buildRolePrompt("scout", context) },
    ],
    tools: [],
    modalities: ["text"],
    ...(signal ? { signal } : {}),
  } as unknown as ModelRequest;
}

const valid: ScoutDecision = { ...policyScout(context), hook: "H1", reason: "model chose H1" };
const validText = JSON.stringify(valid);

async function run(answers: (string | Error)[], budget = 10, timeoutMs = 5000) {
  const inner = scriptedProvider(answers);
  const events: AgentEvent[] = [];
  const guarded = createGuardedProvider({ id: "g", inner, budget: budgetOf(budget), timeoutMs, onEvent: (e) => events.push(e) });
  const res = await guarded.generate(request());
  return { inner, events, envelope: parseEnvelope("scout", res.content) };
}

describe("guarded provider", () => {
  it("returns the model decision when its output is valid", async () => {
    const { inner, events, envelope } = await run([validText]);
    expect(envelope).toMatchObject({ decidedBy: "model", fallbackReason: null, modelCalls: 1 });
    expect(envelope.decision).toEqual(valid);
    expect(inner.calls).toHaveLength(1);
    expect(events).toEqual([]);
  });

  it("accepts fenced json with surrounding prose", async () => {
    const { envelope } = await run([`Here is my plan:\n\`\`\`json\n${validText}\n\`\`\``]);
    expect(envelope.decidedBy).toBe("model");
  });

  it("retries once after invalid output", async () => {
    const { inner, events, envelope } = await run(["not json at all", validText]);
    expect(envelope).toMatchObject({ decidedBy: "model", modelCalls: 2, fallbackReason: null });
    expect(inner.calls).toHaveLength(2);
    expect(events.map((e) => e.kind)).toEqual(["model.invalid"]);
  });

  it("falls back to policy after two invalid outputs", async () => {
    const { inner, events, envelope } = await run(["nope", JSON.stringify({ hook: "H9" })]);
    expect(envelope).toMatchObject({ decidedBy: "policy", fallbackReason: "invalid-output", modelCalls: 2 });
    expect(envelope.decision).toEqual(policyScout(context));
    expect(inner.calls).toHaveLength(2);
    expect(events.map((e) => e.kind)).toEqual(["model.invalid", "model.invalid", "model.fallback"]);
    expect(events.every((e) => e.role === "scout")).toBe(true);
  });

  it("does not call the model when the budget is exhausted", async () => {
    const { inner, events, envelope } = await run([validText], 0);
    expect(inner.calls).toHaveLength(0);
    expect(envelope).toMatchObject({ decidedBy: "policy", fallbackReason: "budget-exhausted", modelCalls: 0 });
    expect(events.map((e) => e.kind)).toEqual(["model.fallback"]);
  });

  it("stops retrying when the budget runs out mid-way", async () => {
    const { inner, envelope } = await run(["bad", validText], 1);
    expect(inner.calls).toHaveLength(1);
    expect(envelope).toMatchObject({ decidedBy: "policy", fallbackReason: "budget-exhausted", modelCalls: 1 });
  });

  it("falls back with call-failed when the inner provider throws", async () => {
    const { events, envelope } = await run([new ModelCallError("claude exited with code 1")]);
    expect(envelope.decidedBy).toBe("policy");
    expect(envelope.fallbackReason).toMatch(/^call-failed: claude exited with code 1/);
    expect(events.some((e) => e.kind === "model.failed")).toBe(true);
    expect(events.at(-1)?.kind).toBe("model.fallback");
  });

  it("falls back with timeout when the inner provider hangs", async () => {
    const hanging = {
      id: "hang",
      supports: ["text" as const],
      generate: () => new Promise<never>(() => {}),
    };
    const guarded = createGuardedProvider({ id: "g", inner: hanging, budget: budgetOf(5), timeoutMs: 30 });
    const res = await guarded.generate(request());
    expect(parseEnvelope("scout", res.content)).toMatchObject({ decidedBy: "policy", fallbackReason: "timeout", modelCalls: 2 });
  });

  it("rejects model JSON with an unknown key such as command", async () => {
    const { envelope, inner } = await run([JSON.stringify({ ...valid, command: "rm -rf /" })]);
    expect(inner.calls).toHaveLength(2);
    expect(envelope).toMatchObject({ decidedBy: "policy", fallbackReason: "invalid-output" });
    expect(JSON.stringify(envelope.decision)).not.toContain("rm -rf");
  });

  it("uses the policy without budget or calls when there is no inner model", async () => {
    const budget = budgetOf(3);
    const guarded = createGuardedProvider({ id: "g", inner: null, budget, timeoutMs: 1000 });
    const res = await guarded.generate(request());
    expect(parseEnvelope("scout", res.content)).toMatchObject({ decidedBy: "policy", fallbackReason: null, modelCalls: 0 });
    expect(budget.used).toBe(0);
  });

  it("refuses unknown roles", async () => {
    const guarded = createGuardedProvider({ id: "g", inner: null, budget: budgetOf(1), timeoutMs: 1000 });
    await expect(guarded.generate(request("intruder"))).rejects.toThrow(/unknown role/);
  });

  it("does not let a throwing event listener break the call", async () => {
    const guarded = createGuardedProvider({
      id: "g",
      inner: scriptedProvider(["bad", "bad"]),
      budget: budgetOf(5),
      timeoutMs: 1000,
      onEvent: () => {
        throw new Error("listener");
      },
    });
    const res = await guarded.generate(request());
    expect(parseEnvelope("scout", res.content).decidedBy).toBe("policy");
  });
});

describe("parseEnvelope", () => {
  it("rejects malformed envelopes", () => {
    expect(() => parseEnvelope("scout", "{}")).toThrow();
    expect(() => parseEnvelope("scout", { decidedBy: "model", decision: { hook: "H1" }, fallbackReason: null, modelCalls: 1 })).toThrow();
    expect(() => parseEnvelope("scout", { decidedBy: "model", decision: valid, fallbackReason: null, modelCalls: 1, extra: 1 })).toThrow();
  });
});
