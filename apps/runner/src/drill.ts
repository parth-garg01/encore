// `encore drill`: kill a real controller process at a chosen point, resume it and check what recovery did (PRD 7).
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { TERMINAL_CASE_STATES, canonicalJson } from "@encore/contracts";
import { runningEditors } from "@encore/repair";
import { openRunStore, writeFileAtomic } from "@encore/state";
import type { LeaseRow } from "@encore/state";
import { CapabilityError, EXIT, integer, oneOf, print, printJson, warn } from "./cli-args.ts";
import type { Flags } from "./cli-args.ts";
import { isUnavailable, loadReport } from "./deps.ts";
import type { DrillPoint, ReportDeps } from "./deps.ts";
import { BARRIER_FILE, DRILL_POINTS } from "./drill-barrier.ts";
import { ConfigError } from "./errors.ts";
import { readFixturePrs } from "./fixtures/fixture-pr.ts";
import { createFixtureReport } from "./fixtures/fixture-repair.ts";
import { runsRoot as defaultRunsRoot } from "./paths.ts";
import { LAB_KINDS, requireRealDeps } from "./wiring.ts";
import type { LabKind } from "./wiring.ts";

const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));
const CHILD_TIMEOUT_MS = 30 * 60_000;

/** The operation that must be in flight when the controller is killed at each point (none is guaranteed at a checkpoint). */
const IN_FLIGHT: Record<DrillPoint, string | null> = {
  "case-active": "lab.runCase.exercise",
  checkpoint: null,
  "repair-complete": "repair.request",
  report: "report.write",
  "pr-create": "pr.create",
};

export interface DrillIdentity {
  runId: string;
  point: DrillPoint;
  childPid: number | undefined;
  host: string;
  /** Parsed drill-barrier.json. */
  barrier: unknown;
  lease: LeaseRow | null;
}

/** Why the drill must not kill, or null when the barrier and the lease both name the child this drill started. */
export function checkDrillIdentity({ runId, point, childPid, host, barrier, lease }: DrillIdentity): string | null {
  if (childPid === undefined) return "the controller process has no pid";
  const b = (barrier ?? {}) as { pid?: unknown; point?: unknown; runId?: unknown };
  if (b.pid !== childPid) return `the barrier was written by pid ${String(b.pid)}, not by the child ${childPid}`;
  if (b.point !== point || b.runId !== runId) return "the barrier belongs to another drill point or run";
  if (!lease) return "the run has no lease";
  if (lease.pid !== childPid || lease.host !== host)
    return `the run lease is held by pid ${lease.pid} on ${lease.host}, not by the child ${childPid}`;
  if (!lease.owner.startsWith(`controller:${childPid}:`)) return `the lease owner ${lease.owner} is not the child controller`;
  return null;
}

export interface DrillState {
  status: string;
  maxCases: number;
  counters: Record<string, number>;
  lastSeq: number;
  cases: { caseId: string; phase: string }[];
  /** Baseline observations per case and lines of its executions.jsonl. */
  executions: Record<string, { observations: number; lines: number }>;
  journal: { key: string; operation: string; status: string; beginCount: number; digest: string | null }[];
  checkpoint: { generation: number; step: string; digest: string; workflowKey: string } | null;
  /** Generation files without a committed row. */
  orphanedCheckpoints: string[];
  /** Head branches of the fixture pull requests. */
  pullRequests: string[];
}

function countLines(path: string): number {
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).length : 0;
}

function readState(runDir: string): DrillState {
  const store = openRunStore(runDir, { readOnly: true });
  try {
    const run = store.runs.get();
    if (!run) throw new Error(`no run record in ${runDir}`);
    const cases = store.cases.list().map((c) => ({ caseId: c.caseId, phase: c.phase }));
    const observations = store.observations.list().filter((o) => o.revision === "baseline");
    const checkpoints = store.checkpoints.list();
    const committed = new Set(checkpoints.map((c) => `gen-${c.generation}.json`));
    const latest = checkpoints.at(-1);
    return {
      status: run.status,
      maxCases: run.limits.maxCases,
      counters: store.counters.get(),
      lastSeq: store.events.lastSeq(),
      cases,
      executions: Object.fromEntries(
        cases.map(({ caseId }) => [
          caseId,
          {
            observations: observations.filter((o) => o.caseId === caseId).length,
            lines: countLines(join(runDir, "cases", caseId, "executions.jsonl")),
          },
        ]),
      ),
      journal: store.journal.list().map((e) => ({
        key: e.key,
        operation: e.operation,
        status: e.status,
        beginCount: e.beginCount,
        digest: e.digest,
      })),
      checkpoint: latest
        ? { generation: latest.generation, step: latest.step, digest: latest.digest, workflowKey: latest.workflowKey }
        : null,
      orphanedCheckpoints: readdirSync(join(runDir, "checkpoints")).filter((f) => /^gen-\d+\.json$/.test(f) && !committed.has(f)),
      pullRequests: readFixturePrs(runDir).map((p) => p.branch),
    };
  } finally {
    store.close();
  }
}

export interface Assertion {
  name: string;
  pass: boolean;
  detail: string;
}

export interface DrillResult {
  runId: string;
  killAfter: DrillPoint;
  seed: number;
  lab: LabKind;
  killedPid: number;
  barrier: unknown;
  before: DrillState;
  after: DrillState;
  /** Last durable checkpoint at the kill. */
  checkpoint: DrillState["checkpoint"];
  lastDurableStep: string | null;
  reusedOperations: number;
  assertions: Assertion[];
  passed: boolean;
}

export interface DrillOptions {
  killAfter?: DrillPoint;
  seed?: number;
  lab?: LabKind;
  env?: NodeJS.ProcessEnv;
  /** Called as soon as the run exists. */
  onRunId?: (runId: string) => void;
}

interface Child {
  proc: ChildProcess;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  isRunning(): boolean;
  stdout(): string;
  stderr(): string;
}

function startCli(args: string[], env: NodeJS.ProcessEnv): Child {
  const proc = spawn(process.execPath, [CLI, ...args], { env, stdio: ["ignore", "pipe", "pipe"], timeout: CHILD_TIMEOUT_MS });
  let stdout = "";
  let stderr = "";
  let running = true;
  proc.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
  // Only the end is ever shown.
  proc.stderr.on("data", (d: Buffer) => (stderr = (stderr + d.toString()).slice(-4000)));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    proc.on("error", reject);
    proc.on("close", (code, signal) => {
      running = false;
      resolve({ code, signal });
    });
  });
  return { proc, exited, isRunning: () => running, stdout: () => stdout, stderr: () => stderr };
}

/** Poll until `ready` returns a value; fails when the child ends first. */
async function waitFor<T>(child: Child, what: string, ready: () => T | undefined): Promise<T> {
  const until = Date.now() + CHILD_TIMEOUT_MS;
  for (;;) {
    const running = child.isRunning();
    const value = ready();
    if (value !== undefined) return value;
    if (!running) throw new Error(`the controller ended before ${what}: ${child.stderr().trim() || "no error output"}`);
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const terminal = (phase: string): boolean => (TERMINAL_CASE_STATES as readonly string[]).includes(phase);

async function reportRenderer(lab: LabKind): Promise<ReportDeps | null> {
  if (lab === "fixture") return createFixtureReport();
  const loaded = await loadReport();
  return isUnavailable(loaded) ? null : loaded;
}

/** The totals on disk must be what the stored state yields now. */
async function checkReport(runDir: string, lab: LabKind): Promise<Assertion> {
  const name = "report-totals-match-state";
  const renderer = await reportRenderer(lab);
  if (!renderer) return { name, pass: false, detail: "report capability is unavailable, totals cannot be checked" };
  const store = openRunStore(runDir, { readOnly: true });
  try {
    const written = (JSON.parse(readFileSync(join(runDir, "report.json"), "utf8")) as { totals?: unknown }).totals;
    const fresh = (JSON.parse(renderer.renderJson(renderer.buildReport(store.snapshot()))) as { totals?: unknown }).totals;
    const pass = canonicalJson(written) === canonicalJson(fresh);
    return { name, pass, detail: pass ? canonicalJson(fresh) : `written ${canonicalJson(written)}, fresh ${canonicalJson(fresh)}` };
  } catch (err) {
    return { name, pass: false, detail: `report.json cannot be read: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    store.close();
  }
}

/** The resumed run has ended, so an editor that still works on it was left behind by a controller (D-035). */
async function checkNoEditorLeft(runDir: string): Promise<Assertion> {
  const name = "no-editor-left";
  try {
    const pids = await runningEditors(runDir);
    return { name, pass: pids.length === 0, detail: pids.length === 0 ? "none running" : `still running: pid ${pids.join(", ")}` };
  } catch (err) {
    return { name, pass: false, detail: `cannot tell: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function checkRecovery(runDir: string, point: DrillPoint, before: DrillState, after: DrillState): Assertion[] {
  const store = openRunStore(runDir, { readOnly: true });
  let events: ReturnType<typeof store.events.after>;
  try {
    events = store.events.after(0, Number.MAX_SAFE_INTEGER);
  } finally {
    store.close();
  }
  const out: Assertion[] = [];
  const add = (name: string, pass: boolean, detail: string): void => void out.push({ name, pass, detail });
  const entryAfter = new Map(after.journal.map((e) => [e.key, e]));

  const completedCases = before.cases.filter((c) => terminal(c.phase));
  const repeatedCases = completedCases.filter(
    (c) => canonicalJson(before.executions[c.caseId]) !== canonicalJson(after.executions[c.caseId]),
  );
  const changedOps = before.journal.filter((e) => {
    const now = entryAfter.get(e.key);
    return e.status === "completed" && (now?.digest !== e.digest || now.beginCount !== e.beginCount);
  });
  add(
    "completed-work-not-repeated",
    repeatedCases.length === 0 && changedOps.length === 0,
    `${completedCases.length} completed case(s); repeated cases: ${repeatedCases.map((c) => c.caseId).join(",") || "none"}; ` +
      `re-executed operations: ${changedOps.map((e) => e.operation).join(",") || "none"}`,
  );

  const inFlight = before.journal.filter((e) => e.status !== "completed");
  // Retried under the same key (begin count 2) or reconciled from the outside world (op.reused with that key).
  const recovered = inFlight.filter((e) => {
    const now = entryAfter.get(e.key);
    return (
      now?.status === "completed" &&
      (now.beginCount > e.beginCount || events.some((v) => v.action === "op.reused" && v.detail.key === e.key))
    );
  });
  const expected = IN_FLIGHT[point];
  add(
    "interrupted-operations-recovered",
    recovered.length === inFlight.length && (expected === null || inFlight.some((e) => e.operation === expected)),
    `in flight at the kill: ${inFlight.map((e) => e.operation).join(",") || "none"}; recovered under the original key: ${recovered.length}`,
  );

  const ids = after.cases.map((c) => c.caseId);
  add(
    "intended-cases-once-and-terminal",
    ids.length === after.maxCases && new Set(ids).size === ids.length && after.cases.every((c) => terminal(c.phase)),
    `${ids.length} of ${after.maxCases} cases: ${after.cases.map((c) => c.phase).join(",")}`,
  );
  add("run-completed", after.status === "completed", `run status ${after.status}`);

  const crashed = events.findIndex((e) => e.action === "runner.crashed");
  const resumed = events.findIndex((e) => e.action === "runner.resumed");
  add(
    "resume-recorded",
    crashed >= 0 && resumed > crashed && (after.counters.resumes ?? 0) === (before.counters.resumes ?? 0) + 1,
    `resumes ${after.counters.resumes ?? 0}`,
  );
  add(
    "event-sequence-has-no-gaps",
    events.every((e, i) => e.seq === i + 1),
    `${events.length} events`,
  );
  if (point === "pr-create") {
    add(
      "no-duplicate-pull-request",
      before.pullRequests.length > 0 && new Set(after.pullRequests).size === after.pullRequests.length,
      `pull requests before ${before.pullRequests.length}, after ${after.pullRequests.length}`,
    );
  }
  return out;
}

/**
 * Start a drill-profile run, kill it at `killAfter` after checking that the process to be killed is the one this drill
 * started, resume it and assert the recovery guarantees. Writes `<runDir>/drill.json`.
 */
export async function runDrill(opts: DrillOptions = {}): Promise<DrillResult> {
  const killAfter = opts.killAfter ?? "case-active";
  const seed = opts.seed ?? 1;
  const lab = opts.lab ?? "real";
  if (killAfter === "pr-create" && lab !== "fixture")
    throw new ConfigError("--kill-after pr-create needs --lab fixture: a drill never opens real pull requests");

  const base: NodeJS.ProcessEnv = { ...(opts.env ?? process.env) };
  delete base.ENCORE_DRILL_BARRIER;
  const root = defaultRunsRoot(base);
  base.ENCORE_RUNS_DIR = root;
  if (killAfter === "pr-create") {
    base.ENCORE_PUBLISH = "true";
    base.ENCORE_FIXTURE_PR = "1";
  }
  if (lab === "real") await requireRealDeps(root, base);

  const run = startCli(["run", "--profile", "drill", "--seed", String(seed), "--lab", lab, "--json"], {
    ...base,
    ENCORE_DRILL_BARRIER: killAfter,
  });
  let resume: Child | null = null;
  try {
    const runId = await waitFor(run, "printing its run id", () => {
      const end = run.stdout().indexOf("\n");
      return end < 0 ? undefined : (JSON.parse(run.stdout().slice(0, end)) as { runId: string }).runId;
    });
    opts.onRunId?.(runId);
    const runDir = join(root, runId);
    const barrierPath = join(runDir, BARRIER_FILE);
    const barrier = await waitFor(run, `reaching the ${killAfter} barrier`, () =>
      existsSync(barrierPath) ? (JSON.parse(readFileSync(barrierPath, "utf8")) as unknown) : undefined,
    );

    const store = openRunStore(runDir, { readOnly: true });
    let lease: LeaseRow | null;
    try {
      lease = store.lease.current();
    } finally {
      store.close();
    }
    const childPid = run.proc.pid;
    const refusal = checkDrillIdentity({ runId, point: killAfter, childPid, host: hostname(), barrier, lease });
    if (refusal !== null || childPid === undefined) throw new Error(`refusing to kill: ${refusal}`);

    const before = readState(runDir);
    process.kill(childPid, "SIGKILL");
    const killed = await run.exited;

    resume = startCli(["resume", "--run", runId, "--json"], base);
    const resumed = await resume.exited;
    const after = readState(runDir);

    const assertions: Assertion[] = [
      {
        name: "killed-at-barrier",
        pass: killed.signal === "SIGKILL",
        detail: `pid ${childPid} ended with ${killed.signal ?? killed.code}`,
      },
      {
        name: "resume-succeeded",
        pass: resumed.code === EXIT.ok,
        detail: resumed.code === EXIT.ok ? "exit 0" : `exit ${resumed.code}: ${resume.stderr().trim()}`,
      },
      ...checkRecovery(runDir, killAfter, before, after),
      await checkReport(runDir, lab),
      await checkNoEditorLeft(runDir),
    ];
    const result: DrillResult = {
      runId,
      killAfter,
      seed,
      lab,
      killedPid: childPid,
      barrier,
      before,
      after,
      checkpoint: before.checkpoint,
      lastDurableStep: before.checkpoint?.step ?? null,
      reusedOperations: after.counters.reusedOperations ?? 0,
      assertions,
      passed: assertions.every((a) => a.pass),
    };
    writeFileAtomic(join(runDir, "drill.json"), `${JSON.stringify(result, null, 2)}\n`);
    return result;
  } finally {
    // Only ever our own children, by their handles.
    for (const child of [run, resume]) if (child?.isRunning()) child.proc.kill("SIGKILL");
  }
}

export async function drillCommand(flags: Flags): Promise<number> {
  const killAfter = oneOf(flags, "kill-after", DRILL_POINTS, "case-active");
  const seed = integer(flags, "seed") ?? 1;
  const lab = oneOf(flags, "lab", LAB_KINDS, "real");
  const json = flags.has("json");
  let result: DrillResult;
  try {
    result = await runDrill({
      killAfter,
      seed,
      lab,
      onRunId: (runId) => (json ? printJson({ runId }) : print(`run ${runId}`)),
    });
  } catch (err) {
    if (err instanceof ConfigError || err instanceof CapabilityError) throw err;
    warn(`encore drill: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT.failure;
  }
  if (json) printJson({ runId: result.runId, killAfter, passed: result.passed, assertions: result.assertions });
  else {
    for (const a of result.assertions) print(`${a.pass ? "PASS" : "FAIL"} ${a.name}: ${a.detail}`);
    print(`drill ${result.passed ? "passed" : "failed"}; last durable step ${result.lastDurableStep ?? "none"}`);
  }
  return result.passed ? EXIT.ok : EXIT.failure;
}
