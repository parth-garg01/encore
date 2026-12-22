// The three real sponsor checks of PRD 10.1. Nothing here may report a test double, a policy answer or a skipped
// test as a pass.
import { buildRolePrompt, parseEnvelope } from "@encore/agents";
import type { EncoreOmega, Envelope, ScoutContext } from "@encore/agents";
import type { ExaminerDecision, GateEvidence, ScoutDecision } from "@encore/contracts";
import { AgentWorkflowRunner, agentStep, defineWorkflow, inputStep, outputStep, tool, toolStep } from "@future-agi/omega-core";
import type { JsonObject } from "@future-agi/omega-core";
import { vitestOutcome } from "./steps.ts";
import type { Command, Outcome, Step } from "./steps.ts";

const SCOUT_INPUT: ScoutContext = {
  ordinal: 0,
  seed: 1,
  hooks: ["H0", "H1", "H2", "H3", "H4"],
  coverage: [],
  sourceRefs: ["src/worker.ts", "src/payments.ts"],
};

export interface Handoff {
  scout: Envelope<ScoutDecision>;
  examiner: Envelope<ExaminerDecision>;
  /** The prompt that the workflow built for the Examiner from the Scout's decision. */
  examinerPrompt: string;
}

/**
 * One Omega workflow with two roles: the Scout plans a case, and a tool step hands that plan to the Examiner.
 * The order counts are a synthetic example, because no lab runs here. Only the model calls and the handoff are tested.
 */
export async function runOmegaHandoff(omega: EncoreOmega): Promise<Handoff> {
  const seen: { scout?: Envelope<ScoutDecision>; prompt?: string } = {};
  const handoff = tool({
    name: "handoff_plan",
    description: "Hands the Scout's validated plan to the Examiner.",
    inputSchema: { type: "object", properties: { envelope: { type: "string" } }, required: ["envelope"], additionalProperties: false },
    execute: async (input: JsonObject) => {
      seen.scout = parseEnvelope("scout", input.envelope);
      const { hook, deliveryPattern } = seen.scout.decision;
      seen.prompt = buildRolePrompt("examiner", {
        caseId: "case_synthetic_example",
        hook,
        deliveryPattern,
        verdict: "reproduced",
        violated: ["one-charge-per-order"],
        counts: [{ orderId: "A", charges: 2, orders: 1, receipts: 1 }],
        inputs: [{ orderId: "A" }],
      });
      return seen.prompt;
    },
  });
  // The runner looks tools up in the runtime, not in the workflow.
  omega.runtime.tools.register(handoff);
  const { scout, examiner } = omega.agents;
  const { workflow } = defineWorkflow({
    name: "encore-sponsor-handoff",
    steps: [
      inputStep("input"),
      agentStep("scout", scout.spec, { input: "{{input.prompt}}" }),
      toolStep("handoff_plan", handoff, { arguments: { envelope: "{{nodes.scout.content}}" } }),
      agentStep("examiner", examiner.spec, { input: "{{nodes.handoff_plan.content}}" }),
      outputStep("final"),
    ],
  });
  const runner = new AgentWorkflowRunner({ runtime: omega.runtime, agents: [scout.spec, examiner.spec] });
  const result = await runner.run(workflow, { input: { prompt: buildRolePrompt("scout", SCOUT_INPUT) } });
  if (result.status !== "succeeded" || !seen.scout || !seen.prompt) throw new Error(`the Omega workflow ended as ${result.status}`);
  const output = result.output as unknown;
  const content = typeof output === "string" ? output : ((output as { content?: unknown } | null)?.content ?? output);
  return { scout: seen.scout, examiner: parseEnvelope("examiner", content), examinerPrompt: seen.prompt };
}

export async function omegaOutcome(omega: EncoreOmega): Promise<Outcome> {
  if (!omega.qualifying)
    return { status: "blocked", detail: "no real model is available", fix: omega.capability.fix ?? "Install Claude Code." };
  const h = await runOmegaHandoff(omega);
  for (const [role, e] of [
    ["scout", h.scout],
    ["examiner", h.examiner],
  ] as const)
    if (e.decidedBy !== "model")
      return {
        status: "failed",
        detail: `${role}: the model gave no valid answer (${e.fallbackReason ?? "unknown reason"}), so the policy answered`,
      };
  return {
    status: "passed",
    detail: `${omega.modelProfile}: Scout chose ${h.scout.decision.hook ?? "no hook"}, handed off to Examiner, ${h.scout.modelCalls + h.examiner.modelCalls} model calls`,
  };
}

/** A lookup passes when SonarQube answered about a real analysis. The gate status is reported, not judged. */
export function sonarOutcome(gate: GateEvidence): Outcome {
  if (gate.status === "unavailable") return { status: "failed", detail: gate.detail };
  if (gate.status === "pending")
    return {
      status: "blocked",
      detail: `SonarQube answered, but the project has no analysis (${gate.detail})`,
      fix: "Run a scan of the project first, for example through CI.",
    };
  return {
    status: "passed",
    detail: `lookup answered; this is not an approval. Gate for ${gate.revision?.slice(0, 7)}: ${gate.status} (${gate.detail})`,
  };
}

/** The token may only go to a real server over HTTPS. A local address would be a test double. */
function sonarHostProblem(url: string | undefined): string | null {
  if (!url?.trim()) return null;
  try {
    const { protocol, hostname } = new URL(url);
    if (protocol !== "https:") return "SONAR_HOST_URL is not an https URL";
    return /^(localhost|.*\.localhost|127\..*|0\.0\.0\.0|\[::1\])$/.test(hostname) ? "SONAR_HOST_URL is a local address" : null;
  } catch {
    return "SONAR_HOST_URL is not a URL";
  }
}

export interface SponsorChecks {
  env: NodeJS.ProcessEnv;
  model: { ready: boolean; detail: string; fix: string | null };
  tirionInstalled: boolean;
  omega: () => Promise<Outcome>;
  tirionTest: Command;
  sonar: () => Promise<GateEvidence>;
}

export function sponsorSteps(c: SponsorChecks): Step[] {
  const tirion: Step["missing"] = [];
  if (!c.tirionInstalled) tirion.push({ detail: "the Tirion binary was not found", fix: "Install Tirion or set ENCORE_TIRION_BIN." });
  if (c.env.ENCORE_SKIP_REAL_TIRION === "1") tirion.push({ detail: "ENCORE_SKIP_REAL_TIRION=1 turns the real edit off", fix: "Unset it." });

  const sonar: Step["missing"] = ["SONAR_TOKEN", "SONAR_ORGANIZATION", "SONAR_PROJECT_KEY"]
    .filter((name) => !c.env[name]?.trim())
    .map((name) => ({ detail: `${name} is not set`, fix: `Set ${name}.` }));
  const host = sonarHostProblem(c.env.SONAR_HOST_URL);
  if (host) sonar.push({ detail: host, fix: "Use the https address of your SonarQube server, or unset it for sonarcloud.io." });

  return [
    {
      name: "omega",
      missing: c.model.ready ? [] : [{ detail: c.model.detail, fix: c.model.fix ?? "Install Claude Code and sign in." }],
      run: c.omega,
    },
    { name: "tirion", missing: tirion, run: () => vitestOutcome(c.tirionTest, { allowSkips: false }) },
    { name: "sonarqube", missing: sonar, run: async () => sonarOutcome(await c.sonar()) },
  ];
}

/** Last guard before text is printed: no value of a credential variable may be in it. */
export function hideSecrets(text: string, env: NodeJS.ProcessEnv): string {
  return Object.entries(env)
    .filter(([name, value]) => /TOKEN|API_KEY|SECRET|PASSWORD/.test(name) && (value?.trim().length ?? 0) >= 6)
    .reduce((out, [, value]) => out.replaceAll(value!.trim(), "[redacted]"), text);
}
