import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { Candidate, nowIso, parseRecord, trimTrailingSlashes } from "@encore/contracts";
import type {
  Capability,
  Finding,
  GateEvidence,
  LabAdapter,
  RepairRequest,
  RepairResult,
  ReportRecord,
  RunSnapshot,
  TargetManifestResolved,
} from "@encore/contracts";
import type { EncoreOmega } from "@encore/agents";
import type {
  Published,
  RepairDeps,
  SonarClient,
  SonarConfig,
  WaitOptions,
  createGhPort,
  publishBody,
  publishCandidate,
} from "@encore/repair";
import { envInt } from "./config.ts";
import { defaultManifestPath } from "./manifest.ts";
import type { ModelHooks } from "./model-hooks.ts";

export type DrillPoint = "case-active" | "checkpoint" | "repair-complete" | "report" | "pr-create";

export interface PrClient {
  findByHead(branch: string): Promise<string | null>;
  createDraft(opts: { branch: string; title: string; body: string }): Promise<string>;
}

/** Idempotent: a repeat after a crash returns the same pull request. */
export type PublishCandidate = (candidate: Candidate, finding: Finding | null) => Promise<Published>;

export interface ReportDeps {
  buildReport(snapshot: RunSnapshot): ReportRecord;
  renderMarkdown(report: ReportRecord): string;
  renderHtml(report: ReportRecord): string;
  renderJson(report: ReportRecord): string;
  /** The one-page handover. Absent in the fixture report. */
  renderMorning?(snapshot: RunSnapshot, report: ReportRecord): { md: string; html: string; speech: string };
}

export interface CoordinatorDeps {
  /** B: createCheckoutLab(...) or the fixture lab. */
  lab: LabAdapter;
  /** C: (req) => runRepair(req, deps) or the fixture. null: findings stay open and capability "repair" is unavailable. */
  repair: ((req: RepairRequest) => Promise<RepairResult>) | null;
  /** C: quality gate checker. null: GateEvidence status "unavailable". */
  gate: ((candidate: Candidate) => Promise<GateEvidence>) | null;
  /** C: report builder and renderers. null: capability "report" is unavailable and no report is written. */
  report: ReportDeps | null;
  /** Pushes the candidate commit and opens or finds its draft pull request. Only used with ENCORE_PUBLISH=true. */
  publish?: PublishCandidate | null;
  /** The fixture pull-request client. Only used with ENCORE_PUBLISH=true. */
  prClient?: PrClient | null;
  omega: EncoreOmega;
  /** True when any fixture dependency is used: the run is non-qualifying and events carry fixture:true. */
  fixture: boolean;
  clock?: () => number;
  /** Drill-only test barrier. The coordinator calls it only when ENCORE_DRILL_BARRIER names the point, once per run. */
  barrier?: (point: DrillPoint, info: Record<string, unknown>) => void;
  /** Test-only: how long an idle lane waits before it polls again (default 50 ms); `onWait` gets the number of waiting lanes. */
  idlePoll?: { ms: number; onWait?: (waiters: number) => void };
  /** Late-bound budget and agent-event sink created with `createModelHooks()`. */
  modelHooks?: ModelHooks;
  /** Test hook called at the start of every workflow tool step. */
  toolHook?: (tool: string, info: { unitKey: string }) => void | Promise<void>;
  /** Manifest resolution override (for example the lab's `resolveManifest`). Defaults to `resolveManifestLocal`. */
  resolveManifest?: (path: string) => TargetManifestResolved | Promise<TargetManifestResolved>;
  /** Recorded in manifest.json. Defaults to "fixture" when `fixture` is true, else "real". */
  labKind?: "fixture" | "real";
}

export interface Unavailable {
  unavailable: Capability;
}

export function isUnavailable(value: unknown): value is Unavailable {
  return typeof value === "object" && value !== null && "unavailable" in value;
}

async function loadOptional(pkg: string, names: string[], capability: string, fix: string): Promise<Record<string, unknown> | Unavailable> {
  const unavailable = (detail: string): Unavailable => ({ unavailable: { name: capability, status: "unavailable", detail, fix } });
  let mod: Record<string, unknown>;
  try {
    mod = (await import(pkg)) as Record<string, unknown>;
  } catch {
    return unavailable(`${pkg} is not available in this build`);
  }
  const missing = names.filter((n) => typeof mod[n] !== "function");
  if (missing.length > 0) return unavailable(`${pkg} is not available in this build (missing ${missing.join(", ")})`);
  return mod;
}

export interface LabModule {
  createCheckoutLab: (opts?: unknown) => LabAdapter;
  resolveManifest?: (path: string) => TargetManifestResolved | Promise<TargetManifestResolved>;
  runRegressionTest?: RepairDeps["runRegressionTest"];
}
export interface RepairModule {
  runRepair: (req: RepairRequest, deps: RepairDeps) => Promise<RepairResult>;
}
interface PublishModule {
  createGhPort: typeof createGhPort;
  publishBody: typeof publishBody;
  publishCandidate: typeof publishCandidate;
}
interface SonarModule {
  createSonarClient: (config: SonarConfig) => SonarClient;
  sonarConfigFromEnv: (env: NodeJS.ProcessEnv) => SonarConfig;
}
export type ReportModule = ReportDeps;

export async function loadLab(): Promise<LabModule | Unavailable> {
  const mod = await loadOptional(
    "@encore/lab",
    ["createCheckoutLab"],
    "lab",
    "Use --lab fixture for development, or install the lab package.",
  );
  return mod as unknown as LabModule | Unavailable;
}

export async function loadRepair(): Promise<RepairModule | Unavailable> {
  const mod = await loadOptional("@encore/repair", ["runRepair"], "repair", "Install the repair package; findings stay open without it.");
  return mod as unknown as RepairModule | Unavailable;
}

export interface RealDeps {
  lab: LabAdapter;
  resolveManifest: LabModule["resolveManifest"] | null;
  repair: CoordinatorDeps["repair"];
  gate: CoordinatorDeps["gate"];
  publish: PublishCandidate | null;
  report: ReportDeps | null;
}

export function gitToplevel(dir: string): string {
  const args = ["-C", dir, "rev-parse", "--show-toplevel"];
  return execFileSync("git", args, { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Options for `createCheckoutLab`. `sourceDir` is the target source; the lab wants the git checkout that contains it. */
export function labOptions(env: NodeJS.ProcessEnv, sourceDir: string): { repoRoot: string; portBase: number; env: NodeJS.ProcessEnv } {
  return { repoRoot: gitToplevel(sourceDir), portBase: Number(env.ENCORE_PORT_BASE) || 14000, env };
}

/** The coordinator sets `sandboxRoot` to `<runDir>/repairs/<candidateId>`. Anything else is refused. */
export function runDirOf(req: Pick<RepairRequest, "sandboxRoot" | "candidateId">): string {
  const runDir = dirname(dirname(req.sandboxRoot));
  if (resolve(req.sandboxRoot) !== req.sandboxRoot || join(runDir, "repairs", req.candidateId) !== req.sandboxRoot)
    throw new Error(`repair sandbox ${req.sandboxRoot} is not <runDir>/repairs/${req.candidateId}`);
  return runDir;
}

/** The `previousFailures` text of an evidence packet, or null when there is none (or the clipped packet is not JSON). */
function followUpOf(evidencePacket: string): string | null {
  let failures: unknown;
  try {
    failures = (JSON.parse(evidencePacket) as { previousFailures?: unknown } | null)?.previousFailures;
  } catch {
    return null;
  }
  const text = Array.isArray(failures) ? failures.filter((f) => typeof f === "string").join("\n") : failures;
  return typeof text === "string" && text !== "" ? text : null;
}

export function createRepairAdapter(opts: {
  runRepair: RepairModule["runRepair"];
  runRegressionTest: RepairDeps["runRegressionTest"];
  env: NodeJS.ProcessEnv;
}): (req: RepairRequest) => Promise<RepairResult> {
  return async (req) => {
    const runDir = runDirOf(req);
    const deps: RepairDeps = { runDir, runRegressionTest: opts.runRegressionTest, env: opts.env };
    if (req.attempt > 1) {
      const stored: unknown = JSON.parse(readFileSync(join(req.sandboxRoot, "candidate.json"), "utf8"));
      deps.previous = parseRecord(Candidate, stored);
      deps.followUp = followUpOf(req.evidencePacket);
    }
    return opts.runRepair(req, deps);
  };
}

/** CI has to test and scan the pull request first, so its gate gets steady polls for about 20 minutes. */
export function pullRequestWait(env: NodeJS.ProcessEnv): Required<WaitOptions> {
  const pollS = envInt(env, "ENCORE_GATE_POLL_S") ?? 20;
  const timeoutS = envInt(env, "ENCORE_GATE_TIMEOUT_S") ?? 1200;
  return { maxPolls: Math.ceil(timeoutS / pollS) + 1, baseDelayMs: pollS * 1000, maxDelayMs: pollS * 1000 };
}

/** null without a configured client, so the coordinator records the gate as "unavailable". */
export function createGateAdapter(
  client: Pick<SonarClient, "configured" | "waitForGate"> | null,
  env: NodeJS.ProcessEnv = {},
): CoordinatorDeps["gate"] {
  if (!client?.configured) return null;
  return async (candidate) => {
    const { candidateSha, branch } = candidate;
    const pullRequest = /\/pull\/(\d+)$/.exec(candidate.prUrl ?? "")?.[1];
    if (candidateSha !== null && pullRequest) return client.waitForGate({ sha: candidateSha, branch, pullRequest }, pullRequestWait(env));
    if (candidateSha !== null) return client.waitForGate({ sha: candidateSha, branch });
    return {
      status: "unavailable",
      revision: null,
      projectKey: null,
      branch,
      pullRequest: null,
      analysisId: null,
      url: null,
      conditions: [],
      issues: [],
      checkedAt: nowIso(),
      detail: "the candidate has no commit to check",
    };
  };
}

export const publishOn = (env: NodeJS.ProcessEnv): boolean => env.ENCORE_PUBLISH === "true";

export function createPublishAdapter(mod: PublishModule, env: NodeJS.ProcessEnv, sourceDir: string): PublishCandidate {
  const config = { sourceDir, repo: env.ENCORE_GITHUB_REPO?.trim() ?? "", github: mod.createGhPort() };
  return (candidate, finding) => mod.publishCandidate(config, { candidate, body: mod.publishBody(candidate, finding) });
}

/** Where `runRepair` puts the worktree of one attempt. The fixture repair uses a plain `worktree` directory instead. */
export function repairWorktreePath(sandboxRoot: string, candidateId: string, attempt: number, fixture: boolean): string {
  const path = join(sandboxRoot, `${candidateId}-a${attempt}`);
  return fixture && !existsSync(path) ? join(sandboxRoot, "worktree") : path;
}

/** Path of the target source inside its git checkout, or null when it is not in one. */
export function sourcePrefixOf(sourceDir: string): string | null {
  try {
    return relative(realpathSync(gitToplevel(sourceDir)), realpathSync(sourceDir));
  } catch {
    return null;
  }
}

/** The target source inside a candidate worktree. The fixture worktree is not a checkout, so it may be used as is. */
export function candidateSourceDir(worktree: string, prefix: string | null, fixture: boolean): string {
  const path = prefix === null ? null : join(worktree, prefix);
  if (fixture && (path === null || !existsSync(path))) return worktree;
  if (path === null) throw new Error("cannot locate the target source in the candidate worktree: the source is not in a git checkout");
  return path;
}

/**
 * The real lab, repair worker, quality gate and report builder.
 * integration point for the lead: adjust the signatures of the other packages here and nowhere else.
 * Only the lab is mandatory; a missing repair or report package is recorded as an unavailable capability.
 */
export async function loadRealDeps(opts: { runsRoot: string; env: NodeJS.ProcessEnv }): Promise<RealDeps | Unavailable> {
  const lab = await loadLab();
  if (isUnavailable(lab)) return lab;
  const repair = await loadRepair();
  const report = await loadReport();
  const sonar = await loadOptional(
    "@encore/repair",
    ["createSonarClient", "sonarConfigFromEnv"],
    "gate",
    "Install the repair package; gate evidence is unavailable without it.",
  );
  const { createSonarClient, sonarConfigFromEnv } = sonar as unknown as SonarModule;
  const publishing = await loadOptional(
    "@encore/repair",
    ["createGhPort", "publishBody", "publishCandidate"],
    "publish",
    "Install the repair package.",
  );
  const sourceDir = dirname(defaultManifestPath());
  // Without a pull request there is no analysis to read, so a run that does not publish still needs a token to look for one.
  const gateOn = Boolean(opts.env.SONAR_TOKEN?.trim()) || publishOn(opts.env);
  const { runRegressionTest } = lab;
  return {
    lab: lab.createCheckoutLab(labOptions(opts.env, sourceDir)),
    resolveManifest: lab.resolveManifest ?? null,
    repair:
      isUnavailable(repair) || !runRegressionTest
        ? null
        : createRepairAdapter({ runRepair: repair.runRepair, runRegressionTest, env: opts.env }),
    gate: isUnavailable(sonar) || !gateOn ? null : createGateAdapter(createSonarClient(sonarConfigFromEnv(opts.env)), opts.env),
    publish:
      isUnavailable(publishing) || !publishOn(opts.env)
        ? null
        : createPublishAdapter(publishing as unknown as PublishModule, opts.env, sourceDir),
    report: isUnavailable(report) ? null : report,
  };
}

export async function loadReport(): Promise<ReportModule | Unavailable> {
  const mod = await loadOptional(
    "@encore/report",
    ["buildReport", "renderMarkdown", "renderHtml", "renderJson"],
    "report",
    "Install the report package; no morning report is written without it.",
  );
  return mod as unknown as ReportModule | Unavailable;
}

/**
 * Path-policy check for a candidate. The repair worker reports changed files relative to the git checkout
 * (`examples/checkout/src/orders.ts`), while the manifest's paths are relative to the target source (`src/orders.ts`).
 * With a prefix, every file must sit inside the target source, and is then checked relative to it.
 */
export function pathPolicyViolations(
  changedFiles: readonly string[],
  prefix: string | null,
  editablePaths: readonly string[],
  protectedPaths: readonly string[],
): string[] {
  const within = (file: string, paths: readonly string[]): boolean => paths.some((p) => file === p || file.startsWith(`${p}/`));
  const base = prefix === null || prefix === "" ? null : `${trimTrailingSlashes(prefix)}/`;
  const out: string[] = [];
  for (const file of changedFiles) {
    if (base !== null && !file.startsWith(base)) {
      out.push(`outside the target source: ${file}`);
      continue;
    }
    const rel = base === null ? file : file.slice(base.length);
    if (!within(rel, editablePaths)) out.push(`outside editablePaths: ${file}`);
    if (within(rel, protectedPaths)) out.push(`touches protectedPaths: ${file}`);
  }
  return out;
}
