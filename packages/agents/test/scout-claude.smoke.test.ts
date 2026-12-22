import { AgentWorkflowRunner, agentStep, defineWorkflow, inputStep, outputStep } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { buildRolePrompt, createEncoreOmega, parseEnvelope } from "../src/index.ts";
import type { ScoutContext } from "../src/index.ts";

// Layer smoke: one real `claude` call for the Scout role. Run only with ENCORE_SMOKE_REAL_MODEL=1.
const enabled = process.env.ENCORE_SMOKE_REAL_MODEL === "1";

describe.skipIf(!enabled)("scout via claude-code (real model)", () => {
  it("returns a valid ScoutDecision decided by the model", async () => {
    const model = process.env.ENCORE_SMOKE_MODEL ?? "claude-haiku-4-5";
    let used = 0;
    const omega = createEncoreOmega({
      model: `claude-code:${model}`,
      budget: {
        tryConsume: () => {
          used += 1;
          return used <= 2;
        },
        remaining: () => Math.max(0, 2 - used),
      },
      timeoutS: 120,
    });
    expect(omega.qualifying).toBe(true);

    const context: ScoutContext = {
      ordinal: 0,
      seed: 1,
      hooks: ["H0", "H1", "H2", "H3", "H4"],
      coverage: [],
      sourceRefs: ["src/worker.ts", "src/provider.ts"],
    };
    const spec = omega.agents.scout.spec;
    const workflow = defineWorkflow({
      name: "scout-smoke",
      steps: [inputStep(), agentStep("scout", spec, { input: "{{input.prompt}}" }), outputStep()],
    });
    const runner = new AgentWorkflowRunner({ runtime: omega.runtime, agents: [spec] });
    const result = await runner.run(workflow.workflow, { input: { prompt: buildRolePrompt("scout", context) } });
    expect(result.status).toBe("succeeded");
    const output = result.output as unknown;
    const content = typeof output === "string" ? output : ((output as { content?: unknown })?.content ?? output);
    const envelope = parseEnvelope("scout", content);
    expect(envelope.decidedBy).toBe("model");
  }, 180_000);
});
