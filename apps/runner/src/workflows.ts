import { canonicalJson, sha256 } from "@encore/contracts";
import { assertRoleTools } from "@encore/agents";
import type { EncoreOmega, Role } from "@encore/agents";
import { agentStep, defineWorkflow, inputStep, outputStep, toolStep } from "@future-agi/omega-core";
import type { AgentSpec, AgentWorkflow, ToolDefinition } from "@future-agi/omega-core";

/** Bump when a workflow's steps change: checkpoints of another version are refused, never resumed. */
export const WORKFLOW_VERSION = 1;

export type UnitKind = "scout" | "examine" | "analyze" | "repair";

interface StepDesc {
  id: string;
  kind: "input" | "tool" | "agent" | "output";
  /** Tool name (tool steps) or agent id (agent steps). */
  ref?: string;
  /** Tool arguments, as Omega templates. */
  args?: Record<string, string>;
  /** Agent step input template. */
  input?: string;
}

interface WorkflowDesc {
  name: string;
  role: Role;
  steps: StepDesc[];
}

const CASE_ARGS = { caseId: "{{input.caseId}}" };
const SCOUT_ARGS = { caseId: "{{input.caseId}}", ordinal: "{{input.ordinal}}", seed: "{{input.seed}}" };
const REPAIR_ARGS = { candidateId: "{{input.candidateId}}", findingId: "{{input.findingId}}", attempt: "{{input.attempt}}" };

const tool = (name: string, args: Record<string, string>): StepDesc => ({ id: name, kind: "tool", ref: name, args });
const agentDesc = (role: Role, source: string): StepDesc => ({ id: role, kind: "agent", ref: role, input: `{{nodes.${source}.content}}` });

export const DESCRIPTORS: Record<UnitKind, WorkflowDesc> = {
  scout: {
    name: "encore-scout",
    role: "scout",
    steps: [
      { id: "input", kind: "input" },
      tool("read_source", SCOUT_ARGS),
      agentDesc("scout", "read_source"),
      tool("persist_plan", { ...SCOUT_ARGS, envelope: "{{nodes.scout.content}}" }),
      { id: "final", kind: "output" },
    ],
  },
  examine: {
    name: "encore-examine",
    role: "examiner",
    steps: [
      { id: "input", kind: "input" },
      tool("run_control", CASE_ARGS),
      tool("run_exercise", CASE_ARGS),
      tool("run_reproduction", CASE_ARGS),
      tool("record_evidence", CASE_ARGS),
      { id: "final", kind: "output" },
    ],
  },
  analyze: {
    name: "encore-analyze",
    role: "examiner",
    steps: [
      { id: "input", kind: "input" },
      tool("examiner_context", CASE_ARGS),
      agentDesc("examiner", "examiner_context"),
      tool("record_analysis", { ...CASE_ARGS, envelope: "{{nodes.examiner.content}}" }),
      { id: "final", kind: "output" },
    ],
  },
  repair: {
    name: "encore-repair",
    role: "maintainer",
    steps: [
      { id: "input", kind: "input" },
      tool("maintainer_context", REPAIR_ARGS),
      agentDesc("maintainer", "maintainer_context"),
      tool("request_repair", { ...REPAIR_ARGS, envelope: "{{nodes.maintainer.content}}" }),
      tool("replay_candidate", REPAIR_ARGS),
      tool("check_gate", REPAIR_ARGS),
      tool("record_review", REPAIR_ARGS),
      { id: "final", kind: "output" },
    ],
  },
};

export const TOOL_NAMES: readonly string[] = [
  ...new Set(Object.values(DESCRIPTORS).flatMap((d) => d.steps.flatMap((s) => (s.kind === "tool" && s.ref ? [s.ref] : [])))),
];

/** Encore's own fingerprint: stable across processes; Omega's graph fingerprint stays a second guard on resume. */
export function workflowFingerprint(kind: UnitKind): string {
  const desc = DESCRIPTORS[kind];
  return sha256(
    canonicalJson({
      name: desc.name,
      version: WORKFLOW_VERSION,
      steps: desc.steps.map((s) => ({ id: s.id, kind: s.kind, ref: s.ref ?? null })),
    }),
  );
}

export interface BuiltWorkflow {
  kind: UnitKind;
  workflow: AgentWorkflow;
  fingerprint: string;
  agents: AgentSpec[];
}

/** Build a workflow from the shared descriptors; every tool step must be one the role may use. */
export function buildWorkflow(kind: UnitKind, tools: Record<string, ToolDefinition>, omega: EncoreOmega): BuiltWorkflow {
  const desc = DESCRIPTORS[kind];
  assertRoleTools(
    desc.role,
    desc.steps.flatMap((s) => (s.kind === "tool" && s.ref ? [s.ref] : [])),
  );
  const agents: AgentSpec[] = [];
  const steps = desc.steps.map((s) => {
    if (s.kind === "input") return inputStep(s.id);
    if (s.kind === "output") return outputStep(s.id);
    if (s.kind === "tool") {
      const def = tools[s.ref ?? ""];
      if (!def) throw new Error(`workflow ${desc.name} needs tool ${s.ref}`);
      return toolStep(s.id, def, { arguments: s.args ?? {} });
    }
    const role = s.ref as Role;
    const spec = omega.agents[role].spec;
    agents.push(spec);
    return agentStep(s.id, spec, { input: s.input ?? "" });
  });
  const built = defineWorkflow({ name: desc.name, steps });
  return { kind, workflow: built.workflow, fingerprint: workflowFingerprint(kind), agents };
}
