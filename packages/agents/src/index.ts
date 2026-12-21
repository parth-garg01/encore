// Encore Omega roles (Scout, Examiner, Maintainer) and model providers. See docs/architecture.md, "Model access".
export const PACKAGE = "@encore/agents";

export { extractJson } from "./json.ts";
export {
  ExaminerContext,
  MaintainerContext,
  ROLE_CONTEXTS,
  ROLE_INSTRUCTIONS,
  ROLE_TOOLS,
  ScoutContext,
  assertRoleTools,
  buildRolePrompt,
  readContext,
} from "./prompts.ts";
export { policyDecide, policyExaminer, policyMaintainer, policyScout } from "./policy.ts";
export { createClaudeCodeProvider, claudeArgs, claudeEnv, STRIPPED_ENV } from "./providers/claude-code.ts";
export type { ChildLike, ClaudeCodeProviderConfig, SpawnLike, SpawnOptionsLike } from "./providers/claude-code.ts";
export { createPolicyProvider } from "./providers/policy.ts";
export { createGuardedProvider, parseEnvelope } from "./providers/guarded.ts";
export type { GuardedProviderConfig } from "./providers/guarded.ts";
export { readApprovedSource } from "./source.ts";
export type { ApprovedSource, ReadApprovedSourceOptions } from "./source.ts";
export { GUARDED_PROVIDER_ID, checkModelCapability, createApiProvider, createEncoreOmega, parseModelSetting } from "./omega.ts";
export type { EncoreOmega, EncoreOmegaConfig, ModelSetting } from "./omega.ts";
export { ModelCallError, ROLES, ROLE_SCHEMAS, SourceAccessError, isRole } from "./types.ts";
export type { AgentEvent, AgentEventKind, CallBudget, DecidedBy, Envelope, Role, RoleDecision, RoleDecisionMap } from "./types.ts";
