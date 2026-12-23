import type { ScoutDecision } from "@encore/contracts";
import type { ModelRequest } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { ModelCallError, buildRolePrompt, createGuardedProvider, parseEnvelope, policyScout } from "../src/index.ts";
import { classifyCallFailure, defaultBackoffMs } from "../src/providers/guarded.ts";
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
  const delays: number[] = [];
  const guarded = createGuardedProvider({
    id: "g",
    inner,
    budget: budgetOf(budget),
    timeoutMs,
    onEvent: (e) => events.push(e),
    sleep: (ms) => {
      delays.push(ms);
      return Promise.resolve();
    },
    backoffMs: (retry) => retry * 100,
  });
  const res = await guarded.generate(request());
  return { inner, events, delays, envelope: parseEnvelope("scout", res.content) };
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

  it("falls back with a transient reason when the inner provider keeps throwing", async () => {
    const { events, envelope } = await run([new ModelCallError("claude exited with code 1")]);
    expect(envelope.decidedBy).toBe("policy");
    expect(envelope.fallbackReason).toMatch(/^transient: claude exited with code 1/);
    expect(events.some((e) => e.kind === "model.failed")).toBe(true);
    expect(events.at(-1)?.kind).toBe("model.fallback");
  });

  it("falls back as transient when the inner provider hangs", async () => {
    const hanging = {
      id: "hang",
      supports: ["text" as const],
      generate: () => new Promise<never>(() => {}),
    };
    const guarded = createGuardedProvider({
      id: "g",
      inner: hanging,
      budget: budgetOf(5),
      timeoutMs: 30,
      sleep: () => Promise.resolve(),
    });
    const res = await guarded.generate(request());
    expect(parseEnvelope("scout", res.content)).toMatchObject({
      decidedBy: "policy",
      fallbackReason: "transient: timeout",
      modelCalls: 5,
    });
  });

  it("retries a transient error with backoff and returns the model decision", async () => {
    const boom = new ModelCallError("API error 529 overloaded");
    const { inner, events, delays, envelope } = await run([boom, boom, validText]);
    expect(envelope).toMatchObject({ decidedBy: "model", fallbackReason: null, modelCalls: 3 });
    expect(inner.calls).toHaveLength(3);
    expect(delays).toEqual([100, 200]);
    expect(events.map((e) => e.kind)).toEqual(["model.failed", "model.failed"]);
    expect(events.every((e) => e.reason.startsWith("transient: "))).toBe(true);
  });

  it("falls back after five transient errors", async () => {
    const { inner, events, delays, envelope } = await run([new ModelCallError("ECONNRESET: connection lost")]);
    expect(inner.calls).toHaveLength(5);
    expect(delays).toEqual([100, 200, 300, 400]);
    expect(envelope).toMatchObject({ decidedBy: "policy", modelCalls: 5 });
    expect(envelope.fallbackReason).toMatch(/transient/);
    expect(events.map((e) => e.kind)).toEqual([...Array<string>(5).fill("model.failed"), "model.fallback"]);
  });

  it("falls back at once on a quota error", async () => {
    const { inner, events, delays, envelope } = await run([
      new ModelCallError("claude reported an error: Claude usage limit reached. Your limit resets at 9pm"),
    ]);
    expect(inner.calls).toHaveLength(1);
    expect(delays).toEqual([]);
    expect(envelope).toMatchObject({ decidedBy: "policy", fallbackReason: "quota", modelCalls: 1 });
    expect(events.map((e) => e.kind)).toEqual(["model.failed", "model.fallback"]);
    expect(events[0]?.reason).toMatch(/^quota: /);
  });

  it("does not sleep between invalid-output attempts", async () => {
    const { inner, delays, envelope } = await run(["nope", "still nope", validText]);
    expect(inner.calls).toHaveLength(2);
    expect(delays).toEqual([]);
    expect(envelope).toMatchObject({ decidedBy: "policy", fallbackReason: "invalid-output", modelCalls: 2 });
  });

  it("counts every transient attempt against the budget and stops retrying when it runs out", async () => {
    const { inner, delays, envelope } = await run([new ModelCallError("503 service unavailable")], 2);
    expect(inner.calls).toHaveLength(2);
    expect(delays).toEqual([100]);
    expect(envelope).toMatchObject({ decidedBy: "policy", fallbackReason: "budget-exhausted", modelCalls: 2 });
  });

  it("never sleeps past an abort signal", async () => {
    const controller = new AbortController();
    const inner = scriptedProvider([new ModelCallError("503 service unavailable"), validText]);
    const guarded = createGuardedProvider({
      id: "g",
      inner,
      budget: budgetOf(10),
      timeoutMs: 1000,
      sleep: (_ms, signal) => {
        controller.abort();
        expect(signal).toBe(controller.signal);
        return Promise.resolve();
      },
    });
    await expect(guarded.generate(request("scout", controller.signal))).rejects.toThrow(/aborted/);
    expect(inner.calls).toHaveLength(1);
  });

  it("the default sleep returns early on abort", async () => {
    const controller = new AbortController();
    const inner = scriptedProvider([new ModelCallError("503 service unavailable"), validText]);
    const guarded = createGuardedProvider({ id: "g", inner, budget: budgetOf(10), timeoutMs: 1000, backoffMs: () => 60_000 });
    const pending = guarded.generate(request("scout", controller.signal));
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toThrow(/aborted/);
  });

  it("the default backoff follows the schedule with jitter and a 60 s cap", () => {
    for (const [retry, base] of [
      [1, 5000],
      [2, 15000],
      [3, 45000],
      [4, 60000],
      [9, 60000],
    ] as const) {
      const ms = defaultBackoffMs(retry);
      expect(ms).toBeGreaterThanOrEqual(base * 0.8 - 1);
      expect(ms).toBeLessThanOrEqual(Math.min(60_000, base * 1.2 + 1));
    }
  });

  it("classifies only real plan limits as quota", () => {
    const cases: [string, "transient" | "quota"][] = [
      ["Connection reset by peer", "transient"],
      ["API Error: connection reset", "transient"],
      ["read ECONNRESET", "transient"],
      ["429 rate_limit_error", "transient"],
      ["Server is temporarily limiting requests (not your usage limit) · Rate limited", "transient"],
      ["529 overloaded_error", "transient"],
      ["timeout", "transient"],
      ["You've hit your 5-hour limit · resets 8:10pm (Asia/Calcutta)", "quota"],
      ["You've hit your weekly limit · resets Friday", "quota"],
      ["Claude usage limit reached. Your limit resets at 9pm", "quota"],
      ["Credit balance is too low", "quota"],
      ["quota exhausted; resets in 3h 31m", "quota"],
    ];
    for (const [message, kind] of cases) expect([message, classifyCallFailure(message)]).toEqual([message, kind]);
  });

  it("never retries or sleeps for the policy profile", async () => {
    const delays: number[] = [];
    const budget = budgetOf(5);
    const guarded = createGuardedProvider({
      id: "g",
      inner: null,
      budget,
      timeoutMs: 1000,
      sleep: (ms) => {
        delays.push(ms);
        return Promise.resolve();
      },
    });
    const res = await guarded.generate(request());
    expect(parseEnvelope("scout", res.content)).toMatchObject({ decidedBy: "policy", fallbackReason: null, modelCalls: 0 });
    expect(delays).toEqual([]);
    expect(budget.used).toBe(0);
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
