// Encore coordinator: Omega workflows, journaled effects, scheduling and the fixture lab.
export const PACKAGE = "@encore/runner";

export { Coordinator, Semaphore, createRun, prepareResume, resumeRun, startRun } from "./coordinator.ts";
export type {
  CoordinatorInit,
  CreateRunOptions,
  CreatedRun,
  LabOpSpec,
  ResumeRunOptions,
  ResumedRun,
  RunSummary,
  StartRunOptions,
  UnitSpec,
} from "./coordinator.ts";
export type { CoordinatorDeps, DrillPoint, PrClient, ReportDeps, Unavailable } from "./deps.ts";
export { isUnavailable, loadLab, loadRepair, loadReport } from "./deps.ts";
export { PROFILES, buildRunConfig, configFromLimits, envInt, parseDuration } from "./config.ts";
export type { ConfigOptions, ProfileSpec, RunConfig } from "./config.ts";
export { checkCaseId, checkRunId, repoRoot, resolveRunId, runDir, runsRoot } from "./paths.ts";
export { ConfigError, PausedOperationError, RunNotFoundError, SourceMismatchError } from "./errors.ts";
export { defaultManifestPath, resolveManifestLocal } from "./manifest.ts";
export { journalKey, runJournaled } from "./journaled.ts";
export type { JournalContext, OpSpec, Reconciled } from "./journaled.ts";
export { createModelHooks } from "./model-hooks.ts";
export type { ModelHooks } from "./model-hooks.ts";
export { ordersFor } from "./seed.ts";
export { WORKFLOW_VERSION, workflowFingerprint } from "./workflows.ts";
export * as fixtures from "./fixtures/index.ts";
