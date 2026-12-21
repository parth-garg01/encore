import type { ScoutDecision } from "@encore/contracts";
import { AgentWorkflowRunner, agentStep, defineWorkflow, inputStep, outputStep } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { buildRolePrompt, checkModelCapability, createEncoreOmega, parseEnvelope, parseModelSetting, policyScout } from "../src/index.ts";
import type { AgentEvent, EncoreOmega, Role, ScoutContext } from "../src/index.ts";
import { budgetOf, scriptedProvider } from "./helpers.ts";

const context: ScoutContext = { ordinal: 0, seed: 3, hooks: ["H0", "H2"], coverage: [], sourceRefs: ["src/worker.ts"] };

async function runScout(omega: EncoreOmega): Promise<unknown> {
  const spec = omega.agents.scout.spec;
  const workflow = defineWorkflow({
    name: "scout-test",
    steps: [inputStep(), agentStep("scout", spec, { input: "{{input.prompt}}" }), outputStep()],
  });
  const runner = new AgentWorkflowRunner({ runtime: omega.runtime, agents: [spec] });
  const result = await runner.run(workflow.workflow, { input: { prompt: buildRolePrompt("scout", context) } });
  expect(result.status).toBe("succeeded");
  const output = result.output as unknown;
  const content = typeof output === "string" ? output : ((output as { content?: unknown })?.content ?? output);
  return content;
}

describe("createEncoreOmega with a real Omega run", () => {
  it("answers from the deterministic policy and labels it", async () => {
    const omega = createEncoreOmega({ model: "policy", budget: budgetOf(5), timeoutS: 5, env: {} });
    expect(omega.qualifying).toBe(false);
    expect(omega.capability.status).toBe("degraded");
    const envelope = parseEnvelope("scout", await runScout(omega));
    expect(envelope.decidedBy).toBe("policy");
    expect(envelope.modelCalls).toBe(0);
    expect(envelope.decision).toEqual(policyScout(context));
  });

  it("uses a scripted inner provider and labels it model", async () => {
    const decision: ScoutDecision = { ...policyScout(context), hook: "H0", reason: "scripted" };
    const inner = scriptedProvider([JSON.stringify(decision)]);
    const budget = budgetOf(5);
    const omega = createEncoreOmega({ model: "policy", budget, timeoutS: 5, env: {}, innerOverride: inner });
    expect(omega.qualifying).toBe(false);
    const envelope = parseEnvelope("scout", await runScout(omega));
    expect(envelope).toMatchObject({ decidedBy: "model", modelCalls: 1, fallbackReason: null });
    expect(envelope.decision).toEqual(decision);
    expect(budget.used).toBe(1);
    expect(inner.calls).toHaveLength(1);
  });

  it("falls back to policy and reports events when the scripted model misbehaves", async () => {
    const events: AgentEvent[] = [];
    const omega = createEncoreOmega({
      model: "policy",
      budget: budgetOf(5),
      timeoutS: 5,
      env: {},
      innerOverride: scriptedProvider(["garbage"]),
      onEvent: (e) => events.push(e),
    });
    const envelope = parseEnvelope("scout", await runScout(omega));
    expect(envelope).toMatchObject({ decidedBy: "policy", fallbackReason: "invalid-output", modelCalls: 2 });
    expect(events.at(-1)?.kind).toBe("model.fallback");
  });

  it("defines all three roles", () => {
    const omega = createEncoreOmega({ model: "policy", budget: budgetOf(1), timeoutS: 5, env: {} });
    const roles: Role[] = ["scout", "examiner", "maintainer"];
    for (const role of roles) expect(omega.agents[role].spec.id).toBe(role);
  });
});

describe("parseModelSetting", () => {
  it("parses policy, claude-code and API settings", () => {
    expect(parseModelSetting("policy")).toEqual({ kind: "policy" });
    expect(parseModelSetting("claude-code:claude-haiku-4-5")).toEqual({ kind: "claude-code", model: "claude-haiku-4-5" });
    expect(parseModelSetting("anthropic:claude-sonnet-4-5")).toEqual({
      kind: "api",
      model: "anthropic:claude-sonnet-4-5",
      envKey: "ANTHROPIC_API_KEY",
    });
    expect(parseModelSetting("openai:gpt-5")).toMatchObject({ kind: "api", envKey: "OPENAI_API_KEY" });
    expect(parseModelSetting("custom:foo")).toMatchObject({ kind: "api", envKey: null });
  });

  it("rejects malformed settings", () => {
    for (const bad of ["", "claude", ":model", "vendor:", "bad vendor:x", "a:b c"]) {
      expect(() => parseModelSetting(bad)).toThrow(/invalid model setting/);
    }
  });
});

describe("model capability", () => {
  it("is unavailable and non-qualifying for an API model without a key", async () => {
    const omega = createEncoreOmega({ model: "anthropic:x", budget: budgetOf(5), timeoutS: 5, env: {} });
    expect(omega.qualifying).toBe(false);
    expect(omega.capability).toMatchObject({ name: "model", status: "unavailable" });
    expect(omega.capability.detail).toContain("ANTHROPIC_API_KEY");
    expect(omega.capability.fix).toContain("ANTHROPIC_API_KEY");
    // role calls still work through the policy
    expect(parseEnvelope("scout", await runScout(omega))).toMatchObject({ decidedBy: "policy", modelCalls: 0 });
  });

  it("is unavailable when the claude binary is missing", () => {
    const omega = createEncoreOmega({
      model: "claude-code:m",
      budget: budgetOf(5),
      timeoutS: 5,
      env: { PATH: "/nonexistent-dir" },
      claudeBin: "claude-does-not-exist",
    });
    expect(omega.qualifying).toBe(false);
    expect(omega.capability.status).toBe("unavailable");
  });

  it("is qualifying for claude-code when the binary exists", () => {
    const omega = createEncoreOmega({ model: "claude-code:m", budget: budgetOf(5), timeoutS: 5, env: {}, claudeBin: process.execPath });
    expect(omega.qualifying).toBe(true);
    expect(omega.capability.status).toBe("ready");
  });

  it("checkModelCapability reports key presence without leaking it", async () => {
    const missing = await checkModelCapability("anthropic:x", {});
    expect(missing.status).toBe("unavailable");
    const present = await checkModelCapability("anthropic:x", { ANTHROPIC_API_KEY: "sk-secret-value" });
    expect(present.status).toBe("ready");
    expect(JSON.stringify(present)).not.toContain("sk-secret-value");
    expect((await checkModelCapability("policy")).status).toBe("degraded");
    expect((await checkModelCapability("claude-code:m", {}, "claude-does-not-exist")).status).toBe("unavailable");
  });
});
