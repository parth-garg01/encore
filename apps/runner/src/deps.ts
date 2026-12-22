import type {
  Candidate,
  Capability,
  GateEvidence,
  LabAdapter,
  RepairRequest,
  RepairResult,
  ReportRecord,
  RunSnapshot,
  TargetManifestResolved,
} from "@encore/contracts";
import type { EncoreOmega } from "@encore/agents";
import type { ModelHooks } from "./model-hooks.ts";

export type DrillPoint = "case-active" | "checkpoint" | "repair-complete" | "report" | "pr-create";

export interface PrClient {
  findByHead(branch: string): Promise<string | null>;
  createDraft(opts: { branch: string; title: string; body: string }): Promise<string>;
}

export interface ReportDeps {
  buildReport(snapshot: RunSnapshot): ReportRecord;
  renderMarkdown(report: ReportRecord): string;
  renderHtml(report: ReportRecord): string;
  renderJson(report: ReportRecord): string;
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
  /** Only used when publishing is enabled (ENCORE_PUBLISH=true). */
  prClient?: PrClient | null;
  omega: EncoreOmega;
  /** True when any fixture dependency is used: the run is non-qualifying and events carry fixture:true. */
  fixture: boolean;
  clock?: () => number;
  /** Drill-only test barrier. The coordinator calls it only when ENCORE_DRILL_BARRIER names the point, once per run. */
  barrier?: (point: DrillPoint, info: Record<string, unknown>) => void;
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
}
export interface RepairModule {
  runRepair: (req: RepairRequest, deps?: unknown) => Promise<RepairResult>;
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
  report: ReportDeps | null;
}

/**
 * The real lab, repair worker and report builder.
 * integration point for the lead: adjust the signatures of the other packages here and nowhere else.
 * Only the lab is mandatory; a missing repair or report package is recorded as an unavailable capability.
 */
export async function loadRealDeps(opts: { runsRoot: string; env: NodeJS.ProcessEnv }): Promise<RealDeps | Unavailable> {
  const lab = await loadLab();
  if (isUnavailable(lab)) return lab;
  const repair = await loadRepair();
  const report = await loadReport();
  const labOptions = { runsRoot: opts.runsRoot, portBase: Number(opts.env.ENCORE_PORT_BASE) || 14000 };
  return {
    lab: lab.createCheckoutLab(labOptions),
    resolveManifest: lab.resolveManifest ?? null,
    repair: isUnavailable(repair) ? null : (req) => repair.runRepair(req, {}),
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
