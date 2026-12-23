// Evidence checks for one finished run (PRD 10.1 verify:evidence, T25). Every check compares independent records of the
// same fact: the SQLite store, events.jsonl, the files the lab wrote and the rendered report.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { CASE_TRANSITIONS, EvidenceBundle, OrderInput, REPAIR_TRANSITIONS, TERMINAL_CASE_STATES, canonicalJson, compareCodeUnits, sha256 } from "@encore/contracts";
import type { Candidate, CaseRecord, EventRecord, Observation } from "@encore/contracts";
import { buildReport, renderHtml, renderJson, renderMarkdown } from "@encore/report";
import { digestFile, errText, insideRun, isObject, readJson, same } from "./load.ts";
import type { Json, LoadedRun, ObservationFile } from "./load.ts";

export type Expectation = "overnight" | "recovery";

export interface CheckResult {
  id: string;
  problems: string[];
  warnings: string[];
}

export interface Workload {
  cases: number;
  labExecutions: number;
  baselineExecutions: number;
  candidateExecutions: number;
  repairAttempts: number;
  modelCalls: number;
}

export interface Interruptions {
  workerStops: number;
  controllerCrashes: number;
  controllerResumes: number;
}

export interface VerifyResult {
  runId: string;
  profile: string;
  /** The integrity checks and the expected run type all hold. */
  passed: boolean;
  /** Derived from the evidence, not copied from the stored flag. */
  qualifying: boolean;
  qualityStatus: "verified" | "unverified" | "none";
  startedAt: string;
  endedAt: string | null;
  elapsedMs: number;
  maxWorkGapMs: number;
  workload: Workload;
  interruptions: Interruptions;
  checks: CheckResult[];
}

export const SIX_HOURS_MS = 6 * 3_600_000;
export const MAX_WORK_GAP_MS = 15 * 60_000;
/** Health is emitted every minute; a longer silence means the process or the machine was suspended. */
const HEALTH_WARN_MS = 3 * 60_000;
const CLOCK_SLACK_MS = 5000;
const CLOCK_STEP_MS = 1000;

/**
 * Events that record finished or started agent work. Health ticks, checkpoints, batch markers, model failures and gate
 * lookups are absent on purpose: none of them shows that a case or repair moved forward.
 */
const WORK_ACTIONS = new Set([
  "plan.proposed",
  "lab.executed",
  "control.passed",
  "control.failed",
  "finding.opened",
  "finding.duplicate",
  "analysis.recorded",
  "repair.proposed",
  "repair.completed",
  "replay.finished",
]);

export const isWork = (e: EventRecord): boolean => WORK_ACTIONS.has(e.action) && e.actor !== "health" && !e.fixture;

const OrderInputs = OrderInput.array().min(1);
const ms = (iso: string): number => Date.parse(iso);
const minutes = (n: number): string => `${(n / 60_000).toFixed(1)} min`;
const obsKey = (o: { caseId: string | null; kind: unknown; attempt: unknown; revision: unknown }): string =>
  [o.caseId, o.kind, o.attempt, o.revision].join("|");

function countBy<T>(items: readonly T[], key: (t: T) => string): Map<string, number> {
  const out = new Map<string, number>();
  for (const i of items) out.set(key(i), (out.get(key(i)) ?? 0) + 1);
  return out;
}

class Check implements CheckResult {
  problems: string[] = [];
  warnings: string[] = [];
  readonly id: string;
  constructor(id: string) {
    this.id = id;
  }
  ok(condition: boolean, problem: string): void {
    if (!condition) this.problems.push(problem);
  }
  warn(text: string): void {
    this.warnings.push(text);
  }
}

export function workloadOf(run: LoadedRun): Workload {
  const { cases, observations, candidates } = run.snapshot;
  return {
    cases: cases.length,
    labExecutions: observations.length,
    baselineExecutions: observations.filter((o) => o.revision === "baseline").length,
    candidateExecutions: observations.filter((o) => o.revision === "candidate").length,
    repairAttempts: candidates.reduce((n, c) => n + c.attempt, 0),
    modelCalls: run.snapshot.counters.modelCalls,
  };
}

export function interruptionsOf(run: LoadedRun): Interruptions {
  const count = (action: string): number => run.snapshot.events.filter((e) => e.action === action).length;
  return {
    workerStops: count("worker.stopped"),
    controllerCrashes: count("runner.crashed"),
    controllerResumes: count("runner.resumed"),
  };
}

function checkIdentity(run: LoadedRun): Check {
  const c = new Check("identity");
  const { runDir, manifest, snapshot } = run;
  const { run: rec, cases, observations, findings, candidates, events } = snapshot;
  c.ok(basename(runDir) === rec.runId, `the directory is named ${basename(runDir)}, the run record says ${rec.runId}`);
  const stored: Record<string, unknown> = {
    runId: rec.runId,
    sourceSha: rec.baseSha,
    manifestDigest: rec.manifestDigest,
    startedAt: rec.startedAt,
    profile: rec.profile,
    seed: rec.seed,
    model: rec.modelProfile,
    target: rec.target,
    configDigest: sha256(canonicalJson({ limits: rec.limits, profile: rec.profile, seed: rec.seed })),
  };
  for (const [key, value] of Object.entries(stored))
    c.ok(manifest[key] === value, `manifest.json ${key} is ${String(manifest[key])}, the run record gives ${String(value)}`);
  for (const [what, list] of Object.entries({ case: cases, observation: observations, finding: findings, candidate: candidates, event: events }))
    c.ok(
      list.every((r) => r.runId === rec.runId),
      `a ${what} belongs to another run`,
    );

  const caseIds = new Set(cases.map((x) => x.caseId));
  const findingIds = new Set(findings.map((x) => x.findingId));
  const candidateIds = new Set(candidates.map((x) => x.candidateId));
  for (const o of observations) c.ok(caseIds.has(o.caseId), `observation of unknown case ${o.caseId}`);
  for (const f of findings)
    for (const id of [f.caseId, ...f.reproductionCaseIds]) c.ok(caseIds.has(id), `${f.findingId} cites unknown case ${id}`);
  for (const x of candidates) c.ok(findingIds.has(x.findingId), `${x.candidateId} cites unknown finding ${x.findingId}`);
  for (const e of events) {
    c.ok(e.caseId === null || caseIds.has(e.caseId), `event ${e.seq} cites unknown case ${e.caseId}`);
    c.ok(e.findingId === null || findingIds.has(e.findingId), `event ${e.seq} cites unknown finding ${e.findingId}`);
    c.ok(e.candidateId === null || candidateIds.has(e.candidateId), `event ${e.seq} cites unknown candidate ${e.candidateId}`);
  }
  const dirs = (name: string): string[] => (existsSync(join(runDir, name)) ? readdirSync(join(runDir, name)) : []);
  for (const d of dirs("cases")) c.ok(caseIds.has(d), `cases/${d} is not a case of this run`);
  for (const d of dirs("repairs")) c.ok(candidateIds.has(d), `repairs/${d} is not a candidate of this run`);
  for (const id of caseIds) c.ok(existsSync(join(runDir, "cases", id)), `cases/${id} is missing`);
  return c;
}

function checkEvents(run: LoadedRun): Check {
  const c = new Check("event-log");
  const { events, run: rec } = run.snapshot;
  const text = existsSync(join(run.runDir, "events.jsonl")) ? readFileSync(join(run.runDir, "events.jsonl"), "utf8") : "";
  c.ok(text.endsWith("\n"), "events.jsonl is missing, empty or has a torn last line");
  const lines = text.split("\n").filter(Boolean);
  c.ok(lines.length === events.length, `events.jsonl has ${lines.length} events, the store has ${events.length}`);
  events.forEach((e, i) => {
    if (e.seq !== i + 1 && c.problems.length < 20) c.problems.push(`sequence gap: position ${i + 1} has seq ${e.seq}`);
    const line = lines[i];
    if (line === undefined) return;
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(line);
    } catch {
      // reported as a difference
    }
    if (!same(parsed, e) && c.problems.length < 20) c.problems.push(`events.jsonl line ${i + 1} differs from the store`);
  });
  c.ok(events[0]?.action === "run.started", "the first event is not run.started");
  c.ok(events.filter((e) => e.action === "run.started").length === 1, "there is not exactly one run.started event");
  c.ok(rec.status === "completed", `run status is ${rec.status}, not completed`);
  c.ok(events.filter((e) => e.action === "run.completed").length === 1, "there is not exactly one run.completed event");
  c.ok(
    events.some((e) => e.action === "report.written"),
    "no report.written event",
  );
  return c;
}

function checkTime(run: LoadedRun, now: number): Check {
  const c = new Check("time");
  const { run: rec, events, observations, cases, candidates } = run.snapshot;
  const start = ms(rec.startedAt);
  if (rec.endedAt === null) {
    c.problems.push("the run has no end time");
    return c;
  }
  const end = ms(rec.endedAt);
  c.ok(end > start, "the run ends before it starts");
  c.ok(end <= now + CLOCK_SLACK_MS, "the run ends in the future");
  let previous = start;
  let completed = false;
  for (const e of events) {
    const at = ms(e.at);
    // Time synchronisation may step the clock back by a few milliseconds; that is recorded, not hidden.
    if (previous - at > CLOCK_STEP_MS) c.problems.push(`event ${e.seq} is earlier than the event before it`);
    else if (at < previous) c.warn(`event ${e.seq} is ${previous - at} ms earlier than the event before it (clock step)`);
    if (Math.abs(e.elapsedMs - (at - start)) > 1) c.problems.push(`event ${e.seq} has elapsedMs ${e.elapsedMs}, its time gives ${at - start}`);
    if (e.action === "run.completed") {
      completed = true;
      c.ok(Math.abs(at - end) <= CLOCK_SLACK_MS, `run.completed is at ${e.at}, the run record ends at ${rec.endedAt}`);
    } else if (completed && (isWork(e) || e.actor === "lab")) c.problems.push(`event ${e.seq} (${e.action}) is after run.completed`);
    if (at > now + CLOCK_SLACK_MS) c.problems.push(`event ${e.seq} is in the future`);
    previous = Math.max(previous, at);
    if (c.problems.length > 20) break;
  }
  const inWindow = (at: string): boolean => ms(at) >= start && ms(at) <= end + CLOCK_SLACK_MS;
  for (const o of observations) c.ok(inWindow(o.at), `observation ${obsKey(o)} is outside the run window`);
  const chains: [string, CaseRecord["transitions"]][] = [
    ...cases.map((x): [string, CaseRecord["transitions"]] => [x.caseId, x.transitions]),
    ...candidates.map((x): [string, Candidate["transitions"]] => [x.candidateId, x.transitions]),
  ];
  for (const [id, transitions] of chains)
    transitions.forEach((t, i) => {
      c.ok(inWindow(t.at), `${id}: transition to ${t.to} is outside the run window`);
      const before = transitions[i - 1];
      c.ok(before === undefined || ms(before.at) - ms(t.at) <= CLOCK_STEP_MS, `${id}: transitions are not in time order`);
    });

  // The wall clock can be moved; the monotonic value recorded with health ticks cannot.
  const ticks = events.filter((e) => e.action === "health.tick").map((e) => ({ e, mono: monotonicOf(e) }));
  const measured = ticks.filter((t) => t.mono !== null);
  if (measured.length === 0) c.warn("no monotonic clock value in health ticks: elapsed time rests on the wall clock only");
  else {
    c.ok(measured.length === ticks.length, "some health ticks have no monotonic value");
    // The first tick cannot be compared with run.started; a resumed controller starts a new monotonic clock.
    const resumes = events.filter((e) => e.action === "runner.resumed").map((e) => e.seq);
    measured.forEach((t, i) => {
      const before = measured[i - 1];
      if (before === undefined || resumes.some((s) => s > before.e.seq && s < t.e.seq)) return;
      const wall = ms(t.e.at) - ms(before.e.at);
      const mono = (t.mono ?? 0) - (before.mono ?? 0);
      if (Math.abs(wall - mono) > CLOCK_SLACK_MS)
        c.problems.push(`between events ${before.e.seq} and ${t.e.seq} the wall clock moved ${wall} ms, the monotonic clock ${Math.round(mono)} ms`);
    });
  }
  return c;
}

function monotonicOf(e: EventRecord): number | null {
  for (const [key, value] of Object.entries(e.detail)) if (/^mono/i.test(key) && typeof value === "number") return value;
  return null;
}

/** PRD 12 asks for these in manifest.json. A stored value must agree; a missing one is derived with a warning. */
function checkManifestSummary(run: LoadedRun): Check {
  const c = new Check("manifest-summary");
  const { manifest, snapshot } = run;
  const { startedAt, endedAt } = snapshot.run;
  const missing: string[] = [];
  const near = (key: string, value: unknown, want: number): void =>
    c.ok(typeof value === "number" && Math.abs(value - want) <= CLOCK_SLACK_MS, `manifest.json ${key} is ${String(value)}, the run gives ${want}`);
  if (endedAt !== null) {
    if (manifest.endedAt === undefined || manifest.endedAt === null) missing.push("endedAt");
    else near("endedAt", ms(String(manifest.endedAt)), ms(endedAt));
    if (typeof manifest.elapsedMs !== "number") missing.push("elapsedMs");
    else near("elapsedMs", manifest.elapsedMs, ms(endedAt) - ms(startedAt));
  }
  const compare = (key: string, derived: object): void => {
    const value = manifest[key];
    if (value === undefined || value === null) return void missing.push(key);
    if (!isObject(value)) return;
    for (const [k, v] of Object.entries(derived))
      if (typeof value[k] === "number") c.ok(value[k] === v, `manifest.json ${key}.${k} is ${String(value[k])}, the records give ${String(v)}`);
  };
  compare("workload", workloadOf(run));
  compare("interruptions", interruptionsOf(run));
  if (missing.length > 0) c.warn(`manifest.json has no ${missing.join(", ")}: derived from the run record and events`);
  return c;
}

/** The dataset one execution really used: a replay may add orders to those of its case. */
function datasetOf(f: ObservationFile): Json {
  try {
    const dataset = readJson(join(f.dir, "exec", `${f.observation.kind}-${f.observation.attempt}`, "dataset.json"));
    return isObject(dataset) ? dataset : {};
  } catch {
    return {}; // checkArtifacts reports the missing file
  }
}

function inputsOf(f: ObservationFile): OrderInput[] | null {
  const parsed = OrderInputs.safeParse(datasetOf(f).inputs);
  return parsed.success ? parsed.data : null;
}

/** Two accepted orders that only their order ID tells apart: a repair that deduplicates by customer and amount drops one (T06). */
function hasTwins(inputs: readonly OrderInput[]): boolean {
  const accepted = inputs.filter((i) => i.paymentToken === "tok_ok");
  return accepted.some((a, n) =>
    accepted
      .slice(n + 1)
      .some((b) => a.orderId !== b.orderId && a.customerId === b.customerId && a.amountPaise === b.amountPaise && a.currency === b.currency),
  );
}

/** Every candidate execution that belongs to the attempt the candidate is on now. */
function finalFiles(run: LoadedRun, x: Candidate): ObservationFile[] {
  return run.observationFiles.filter(
    (f) =>
      f.candidateId === x.candidateId &&
      (f.path.startsWith(`repairs/${x.candidateId}/replay/${x.attempt}/`) || f.observation.sourceSha === x.candidateSha),
  );
}

/** Order-level recount of a passing observation, independent of the lab's own verdict. */
function recount(o: Observation, rec: CaseRecord, inputs: readonly OrderInput[]): string | null {
  if (o.invariants.length === 0) return "it has no invariant results";
  const broken = o.invariants.filter((i) => !i.ok).length;
  if (o.verdict === "fail") return broken > 0 ? null : "verdict fail without a violated invariant";
  if (o.verdict !== "pass") return null;
  if (broken > 0) return `verdict pass with ${broken} violated invariants`;
  if (rec.expectedInvariants.includes("conflicting-reuse-rejected")) return null;
  for (const input of inputs) {
    const want = input.paymentToken === "tok_decline" ? 0 : 1;
    const n = o.counts.find((x) => x.orderId === input.orderId);
    if (!n || n.successfulCharges !== want || n.orders !== want || n.receipts !== want)
      return `verdict pass, but order ${input.orderId} has ${n ? `${n.successfulCharges}/${n.orders}/${n.receipts}` : "no"} effects, expected ${want} each`;
  }
  return null;
}

function checkCases(run: LoadedRun): Check {
  const c = new Check("cases");
  const { cases, observations, events, run: rec, findings } = run.snapshot;
  // A kill between a commit and its event can lose that event, so a resumed run gets a warning instead.
  const resumed = interruptionsOf(run).controllerResumes > 0;
  const event = (condition: boolean, problem: string): void => {
    if (condition) return;
    if (resumed) c.warn(`${problem} (the run was resumed)`);
    else c.problems.push(problem);
  };
  c.ok(cases.length > 0, "the run has no cases");
  c.ok(new Set(cases.map((x) => x.caseId)).size === cases.length, "a case ID is repeated");
  event(events.filter((e) => e.action === "plan.proposed").length === cases.length, "plan.proposed events do not match the number of cases");
  for (const x of cases) {
    c.ok((TERMINAL_CASE_STATES as readonly string[]).includes(x.phase), `${x.caseId} is not finished (${x.phase})`);
    c.ok(x.sourceSha === rec.baseSha, `${x.caseId} was planned for source ${x.sourceSha}`);
    let state: string = "planned";
    for (const t of x.transitions) {
      const legal = (CASE_TRANSITIONS as Record<string, readonly string[]>)[state] ?? [];
      c.ok(t.from === state && legal.includes(t.to), `${x.caseId}: illegal transition ${t.from} -> ${t.to}`);
      state = t.to;
    }
    c.ok(state === x.phase, `${x.caseId}: the transitions end at ${state}, the phase is ${x.phase}`);
    const ends = events.filter((e) => e.caseId === x.caseId && (TERMINAL_CASE_STATES as readonly string[]).includes(e.action.replace(/^case\./, "")));
    event(ends.length === 1 && ends[0]?.action === `case.${x.phase}`, `${x.caseId}: no single case.${x.phase} event`);

    const own = observations.filter((o) => o.caseId === x.caseId && o.revision === "baseline");
    const exercises = own.filter((o) => o.kind === "exercise");
    if (x.phase === "passed" || x.phase === "reproduced") {
      const controls = own.filter((o) => o.kind === "control");
      c.ok(controls.length === 1 && controls[0]?.verdict === "pass", `${x.caseId}: ${x.phase} without a passing control`);
      const want = x.phase === "passed" ? "pass" : "fail";
      const least = x.phase === "passed" ? 1 : 2;
      c.ok(
        exercises.length >= least && exercises.every((o) => o.verdict === want),
        `${x.caseId}: ${x.phase}, but its exercises are ${exercises.map((o) => o.verdict).join(",") || "missing"}`,
      );
      if (x.hook !== null && x.interruptions > 0)
        c.ok(
          exercises.every((o) => o.hookReached === true && o.barrierEvents.some((b) => b.hook === x.hook && b.exitObserved)),
          `${x.caseId}: an exercise has no confirmed worker exit at ${x.hook}`,
        );
    }
    if (x.phase === "reproduced")
      c.ok(
        findings.some((f) => f.reproductionCaseIds.includes(x.caseId)),
        `${x.caseId}: reproduced, but no finding cites it`,
      );
  }
  const byId = new Map(cases.map((x) => [x.caseId, x]));
  for (const f of run.observationFiles) {
    const owner = byId.get(f.observation.caseId);
    const inputs = inputsOf(f);
    if (inputs === null) c.problems.push(`${f.path}: its dataset has no valid orders`);
    else if (owner) {
      const why = recount(f.observation, owner, inputs);
      if (why !== null) c.problems.push(`${f.path}: ${why}`);
      if (f.candidateId === null) c.ok(same(inputs, owner.inputs), `${f.path}: the dataset has other orders than the case`);
    }
  }
  const chargeOwner = new Map<string, string>();
  for (const o of observations) {
    if (o.revision === "baseline") c.ok(o.sourceSha === rec.baseSha, `observation ${obsKey(o)} ran source ${o.sourceSha}`);
    // The mock provider gives every charge a random ID, so a repeated ID means copied evidence. Order and receipt IDs do
    // not work here: a repair may derive them from the order.
    for (const id of o.persistedRowIds.charges) {
      const seen = chargeOwner.get(id);
      c.ok(seen === undefined, `charge ${id} appears in ${seen} and ${obsKey(o)}`);
      chargeOwner.set(id, obsKey(o));
    }
  }
  const executed = countBy(
    events.filter((e) => e.action === "lab.executed"),
    (e) => `${obsKey({ caseId: e.caseId, kind: e.detail.kind, attempt: e.detail.attempt, revision: e.detail.revision })}|${String(e.detail.verdict)}`,
  );
  const observed = countBy(observations, (o) => `${obsKey(o)}|${o.verdict}`);
  for (const key of new Set([...executed.keys(), ...observed.keys()])) {
    const [e, o] = [executed.get(key) ?? 0, observed.get(key) ?? 0];
    if (e > o) event(false, `${e} lab.executed events for ${key}, but ${o} observations`);
    else event(e === o, `observation ${key} has no lab.executed event`);
  }
  return c;
}

/** Rewritten by every execution in the same directory, so only the newest observation describes them. */
const OVERWRITTEN = new Set(["case.json", "rows.json", "replay.txt"]);

function checkArtifacts(run: LoadedRun): Check {
  const c = new Check("hashes");
  const { runDir, snapshot, observationFiles, checkpoints, journal } = run;
  const stored = countBy(snapshot.observations, canonicalJson);
  const onDisk = countBy(observationFiles, (f) => canonicalJson(f.observation));
  for (const f of observationFiles)
    c.ok(stored.get(canonicalJson(f.observation)) === onDisk.get(canonicalJson(f.observation)), `${f.path} differs from the store`);
  for (const o of snapshot.observations) c.ok(onDisk.has(canonicalJson(o)), `observation ${obsKey(o)} has no matching file`);

  const newest = new Map<string, string>();
  for (const f of observationFiles) {
    const now = newest.get(f.dir);
    if (now === undefined || ms(f.observation.at) > ms(now)) newest.set(f.dir, f.observation.at);
  }
  for (const f of observationFiles) {
    const hashes = Object.entries(f.observation.artifactHashes);
    const label = `${f.observation.kind}-${f.observation.attempt}`;
    for (const need of [`exec/${label}/rows.json`, `exec/${label}/events.jsonl`, `exec/${label}/dataset.json`])
      c.ok(need in f.observation.artifactHashes, `${f.path} has no digest for ${need}`);
    for (const [rel, digest] of hashes) {
      if (OVERWRITTEN.has(rel) && newest.get(f.dir) !== f.observation.at) continue;
      const path = insideRun(f.dir, rel);
      if (path === null) c.problems.push(`${f.path}: artifact ${rel} is missing or outside the run`);
      else c.ok(digestFile(path) === digest, `${f.path}: artifact ${rel} has changed`);
    }
    const rows = insideRun(f.dir, `exec/${label}/rows.json`);
    if (rows !== null) checkRowIds(c, f.path, f.observation, rows);
  }
  for (const x of snapshot.candidates) {
    c.ok((x.patchPath === null) === (x.patchHash === null), `${x.candidateId}: patch path and patch hash do not go together`);
    if (x.patchPath === null) continue;
    const path = insideRun(runDir, x.patchPath);
    if (path === null) c.problems.push(`${x.candidateId}: patch ${x.patchPath} is missing or outside the run`);
    else {
      c.ok(digestFile(path) === x.patchHash, `${x.candidateId}: the patch does not match its digest`);
      const files = [...readFileSync(path, "utf8").matchAll(/^diff --git a\/.+ b\/(.+)$/gm)].map((m) => m[1] ?? "").sort(compareCodeUnits);
      c.ok(same(files, [...x.changedFiles].sort(compareCodeUnits)), `${x.candidateId}: the patch and changedFiles name different files`);
    }
  }
  for (const cp of checkpoints) {
    const path = insideRun(runDir, `checkpoints/gen-${cp.generation}.json`);
    let digest: string | null = null;
    try {
      const body = path === null ? null : readJson(path);
      digest = isObject(body) && body.digest === cp.digest ? sha256(canonicalJson(body.checkpoint)) : null;
    } catch {
      // reported below
    }
    c.ok(digest === cp.digest, `checkpoint ${cp.generation} is missing or does not match its digest`);
  }
  for (const j of journal) {
    c.ok(j.status === "completed", `operation ${j.operation} (${j.key}) is ${j.status}`);
    if (j.status === "completed") c.ok(sha256(canonicalJson(j.result)) === j.digest, `operation ${j.key} does not match its digest`);
  }
  return c;
}

function checkRowIds(c: Check, where: string, o: Observation, rowsPath: string): void {
  let rows: unknown = null;
  try {
    rows = readJson(rowsPath);
  } catch {
    // reported below
  }
  for (const key of ["charges", "orders", "receipts", "attempts"] as const) {
    const list = isObject(rows) && Array.isArray(rows[key]) ? (rows[key] as Json[]) : null;
    const ids = (list ?? []).map((r) => r.id).filter((id) => typeof id === "string");
    const stored = list !== null && ids.length === list.length;
    c.ok(stored && same(ids.sort(compareCodeUnits), [...o.persistedRowIds[key]].sort(compareCodeUnits)), `${where}: ${key} do not match the stored rows`);
  }
}

function checkReferences(run: LoadedRun): Check {
  const c = new Check("references");
  const { runDir, snapshot } = run;
  const exists = (rel: string, who: string): void => c.ok(insideRun(runDir, rel) !== null, `${who} cites ${rel}, which is missing or outside the run`);
  for (const f of snapshot.findings) {
    c.ok(f.evidencePaths.length > 0, `${f.findingId} has no evidence`);
    for (const p of f.evidencePaths) exists(p, f.findingId);
    c.ok(f.replayCommand.includes(f.runId) && f.replayCommand.includes(f.caseId), `${f.findingId}: the replay command is for another case`);
  }
  for (const x of snapshot.cases) {
    if (x.phase === "blocked" && !existsSync(join(runDir, "cases", x.caseId, "evidence.json"))) continue;
    const rel = `cases/${x.caseId}/evidence.json`;
    try {
      const bundle = EvidenceBundle.parse(readJson(join(runDir, rel)));
      c.ok(bundle.caseId === x.caseId && bundle.runId === x.runId, `${rel} belongs to another case`);
      c.ok(bundle.verdict === (x.phase === "passed" ? "pass" : x.phase), `${rel} says ${bundle.verdict}, the case is ${x.phase}`);
      c.ok(
        bundle.findingId === null || snapshot.findings.some((f) => f.findingId === bundle.findingId && f.reproductionCaseIds.includes(x.caseId)),
        `${rel} cites finding ${bundle.findingId}, which does not cite it back`,
      );
      for (const p of bundle.logPaths) exists(p, rel);
    } catch (err) {
      c.problems.push(`${rel} cannot be read: ${errText(err).slice(0, 200)}`);
    }
  }
  return c;
}

function checkRepairs(run: LoadedRun, expect?: Expectation): Check {
  const c = new Check("repairs-and-quality");
  const { candidates, run: rec } = run.snapshot;
  for (const x of candidates) {
    const id = x.candidateId;
    c.ok(x.parentSha === rec.baseSha, `${id} is based on ${x.parentSha}, the run on ${rec.baseSha}`);
    let state = "proposed";
    for (const t of x.transitions) {
      const legal = (REPAIR_TRANSITIONS as Record<string, readonly string[]>)[state] ?? [];
      c.ok(t.from === state && legal.includes(t.to), `${id}: illegal transition ${t.from} -> ${t.to}`);
      state = t.to;
    }
    c.ok(state === x.state, `${id}: the transitions end at ${state}, the state is ${x.state}`);
    for (const g of [...(x.gate ? [x.gate] : []), ...x.gateHistory])
      if (g.status === "passed" || g.status === "failed") {
        // A second attempt replaces candidateSha, so older history may only be checked for being tied to some revision.
        const current = g === x.gate;
        c.ok(
          g.revision !== null && (!current || g.revision === x.candidateSha),
          `${id}: the ${g.status} gate is for ${g.revision ?? "no revision"}, the candidate is ${x.candidateSha ?? "unknown"}`,
        );
        c.ok(g.projectKey !== null && (g.analysisId !== null || g.url !== null), `${id}: the ${g.status} gate has no analysis reference`);
      }
    if (x.gate === null || (x.gate.status !== "passed" && x.gate.status !== "failed")) {
      c.ok(x.state !== "ready_for_review", `${id} is ready for review without a quality result`);
      if (x.state === "quality_pending") c.warn(`${id}: quality is unverified (gate ${x.gate?.status ?? "absent"})`);
    } else if (x.state === "ready_for_review") c.ok(x.gate.status === "passed", `${id} is ready for review with a ${x.gate.status} gate`);

    if (x.state !== "quality_pending" && x.state !== "ready_for_review") continue;
    c.ok(x.candidateSha !== null && x.candidateSha !== x.parentSha && x.patchPath !== null, `${id}: ${x.state} without its own revision and patch`);
    c.ok(x.policyViolations.length === 0, `${id}: ${x.state} with policy violations`);
    c.ok(x.verification.length > 0 && x.verification.at(-1)?.verdict === "pass", `${id}: ${x.state}, but its last verification did not pass`);
    c.ok(
      x.regressionTest.failsOnBaseline === true && x.regressionTest.passesOnCandidate === true,
      `${id}: the regression test does not fail on the baseline and pass on the candidate`,
    );
    const files = finalFiles(run, x);
    for (const kind of ["replay", "control"])
      c.ok(
        files.some((f) => f.observation.kind === kind),
        `${id}: no candidate ${kind} observation`,
      );
    for (const f of files) {
      c.ok(f.observation.revision === "candidate", `${f.path} is a ${f.observation.revision} observation`);
      c.ok(f.observation.verdict === "pass", `${id}: ${x.state}, but ${f.path} has verdict ${f.observation.verdict}`);
    }
    const all = run.observationFiles.filter((f) => f.candidateId === id);
    for (const v of x.verification)
      c.ok(
        all.some((f) => f.observation.caseId === v.caseId && f.observation.kind === "replay"),
        `${id}: verification of ${v.caseId} has no replay observation`,
      );
    for (const caseId of new Set(files.map((f) => f.observation.caseId))) {
      const last = x.verification.findLast((v) => v.caseId === caseId);
      c.ok(last === undefined || last.verdict === "pass", `${id}: the last verification of ${caseId} is ${last?.verdict}`);
    }
    if (!files.some((f) => f.observation.kind === "replay" && hasTwins(inputsOf(f) ?? []))) {
      const problem = `${id}: no replay has two orders with the same customer and amount`;
      // Replays name the candidate commit since D-010; runs recorded before that did not have to add the twin order.
      if (files.some((f) => f.observation.sourceSha === x.candidateSha)) c.problems.push(problem);
      else c.warn(problem);
    }
    for (const f of files) {
      if (f.observation.sourceSha === x.candidateSha) continue;
      if (f.observation.sourceSha !== rec.baseSha) {
        c.problems.push(`${f.path} ran source ${f.observation.sourceSha}, the candidate is ${x.candidateSha}`);
        continue;
      }
      const sourceDir = String(datasetOf(f).sourceDir);
      if (!sourceDir.includes(`/repairs/${id}/${id}-a${x.attempt}/`)) c.problems.push(`${f.path} ran the baseline source, not the candidate`);
      // Runs from before D-010 was fixed have this; the qualifying run must not.
      else if (expect === "overnight") c.problems.push(`${f.path} records the baseline SHA, not the candidate ${x.candidateSha}`);
      else c.warn(`${f.path} records the baseline SHA; only its source directory ties it to the candidate`);
    }
  }
  return c;
}

/** Ready, with a passed gate for exactly this revision, and every execution of the attempt it is on now passed. */
function isVerifiedRepair(run: LoadedRun, x: Candidate): boolean {
  const files = finalFiles(run, x);
  return (
    x.state === "ready_for_review" &&
    x.candidateSha !== null &&
    x.gate?.status === "passed" &&
    x.gate.revision === x.candidateSha &&
    files.some((f) => f.observation.kind === "replay") &&
    files.every((f) => f.observation.revision === "candidate" && f.observation.verdict === "pass")
  );
}

/** Judges the report total from the replay files. Older report code leaves out repairs that needed a second attempt. */
export function compareVerifiedRepairs(run: LoadedRun, total: number): { problems: string[]; warnings: string[] } {
  const verified = run.snapshot.candidates.filter((x) => isVerifiedRepair(run, x));
  if (total === verified.length) return { problems: [], warnings: [] };
  const firstTry = verified.filter((x) => x.verification.every((v) => v.verdict === "pass")).length;
  return total === firstTry
    ? { problems: [], warnings: [`${verified.length - firstTry} repair(s) that passed after a failed attempt are not counted in verifiedRepairs`] }
    : { problems: [`report total verifiedRepairs is ${total}, the records give ${verified.length}`], warnings: [] };
}

function checkReport(run: LoadedRun): Check {
  const c = new Check("report");
  const { snapshot, runDir } = run;
  const expected = buildReport(snapshot);
  for (const [name, want] of [
    ["report.json", renderJson(expected)],
    ["report.md", renderMarkdown(expected)],
    ["report.html", renderHtml(expected)],
  ] as const) {
    const path = insideRun(runDir, name);
    if (path === null) c.problems.push(`${name} is missing`);
    else c.ok(readFileSync(path, "utf8") === want, `${name} is not what the stored records give`);
  }
  // Recounted here so that an error in the report builder cannot confirm itself.
  const t = expected.totals;
  const phase = (p: string): number => snapshot.cases.filter((x) => x.phase === p).length;
  const recounted = {
    casesPlanned: snapshot.cases.length,
    casesReproduced: phase("reproduced"),
    casesPassed: phase("passed"),
    casesInconclusive: phase("inconclusive"),
    casesBlocked: phase("blocked"),
    failedAttempts: run.observationFiles.filter((f) => f.observation.verdict === "fail").length,
    distinctFindings: new Set(snapshot.findings.map((f) => f.fingerprint)).size,
    modelCalls: run.counters.modelCalls ?? 0,
    resumes: interruptionsOf(run).controllerResumes,
  };
  for (const [key, value] of Object.entries(recounted))
    c.ok(t[key as keyof typeof t] === value, `report total ${key} is ${t[key as keyof typeof t]}, the records give ${value}`);
  c.ok(
    t.casesReproduced + t.casesPassed + t.casesInconclusive + t.casesBlocked === t.casesFinished && t.casesFinished === t.casesPlanned,
    `the case totals do not add up: ${t.casesFinished} of ${t.casesPlanned} finished`,
  );
  const repairs = compareVerifiedRepairs(run, t.verifiedRepairs);
  c.problems.push(...repairs.problems);
  c.warnings.push(...repairs.warnings);
  c.ok(!expected.partial, "the report is partial");
  c.ok(
    expected.endedAt !== null && expected.activeIntervalMs === ms(expected.endedAt) - ms(expected.startedAt),
    "the active interval is not end minus start",
  );
  return c;
}

/** Reasons why the run may not be presented as real agent work. */
function notGenuine(run: LoadedRun): string[] {
  const { run: rec, events, counters, cases } = run.snapshot;
  const out: string[] = [];
  if (rec.modelProfile.startsWith("policy")) out.push(`the model profile is ${rec.modelProfile}`);
  if (run.manifest.lab !== "real") out.push(`the lab is ${String(run.manifest.lab)}`);
  const fixtures = events.filter((e) => e.fixture).length;
  if (fixtures > 0) out.push(`${fixtures} fixture events`);
  const policy = events.filter((e) => e.detail.decidedBy === "policy" || e.action === "model.fallback");
  if (policy.length > 0) out.push(`${policy.length} policy decisions or fallbacks, first at event ${policy[0]?.seq}`);
  for (const x of cases)
    for (const name of ["plan.json", "evidence.json"]) {
      const path = join(run.runDir, "cases", x.caseId, name);
      try {
        const body = readJson(path);
        if (!isObject(body) || body.decidedBy !== "model") out.push(`cases/${x.caseId}/${name} was not decided by the model`);
      } catch {
        if (name === "plan.json" || x.phase !== "blocked") out.push(`cases/${x.caseId}/${name} is missing or unreadable`);
      }
    }
  const disqualified = events.find((e) => e.action === "run.disqualified");
  if (disqualified) out.push(`event ${disqualified.seq} disqualified the run`);
  const decisions = events.filter((e) => e.detail.decidedBy === "model").length;
  if (decisions === 0) out.push("no event records a model decision");
  if (counters.modelCalls < decisions) out.push(`${decisions} model decisions, but only ${counters.modelCalls} model calls`);
  return out;
}

function checkQualifying(run: LoadedRun, reasons: string[]): Check {
  const c = new Check("qualifying");
  if (run.snapshot.run.qualifying) for (const r of reasons) c.problems.push(`presented as qualifying, but ${r}`);
  return c;
}

export function maxWorkGap(run: LoadedRun): { gapMs: number; after: string } {
  const { run: rec, events } = run.snapshot;
  let previous = rec.startedAt;
  let worst = { gapMs: 0, after: rec.startedAt };
  for (const at of [...events.filter(isWork).map((e) => e.at), rec.endedAt ?? events.at(-1)?.at ?? rec.startedAt]) {
    const gapMs = ms(at) - ms(previous);
    if (gapMs > worst.gapMs) worst = { gapMs, after: previous };
    previous = at;
  }
  return worst;
}

function checkOvernight(run: LoadedRun, reasons: string[]): Check {
  const c = new Check("overnight");
  const { run: rec, events } = run.snapshot;
  c.ok(rec.profile === "overnight", `the profile is ${rec.profile}, not overnight`);
  c.ok(rec.qualifying, "the run is not marked as qualifying");
  if (!rec.qualifying) for (const r of reasons) c.problems.push(`not qualifying: ${r}`);
  const elapsed = rec.endedAt === null ? 0 : ms(rec.endedAt) - ms(rec.startedAt);
  c.ok(elapsed >= SIX_HOURS_MS, `the run lasted ${minutes(elapsed)}, less than 360 min`);
  const work = events.filter(isWork);
  const span = work.length === 0 ? 0 : ms(work.at(-1)?.at ?? "") - ms(work[0]?.at ?? "");
  // The recorded end alone could be padded with an idle timer, so the agent work itself must cover the window.
  c.ok(span >= SIX_HOURS_MS - MAX_WORK_GAP_MS, `agent work spans ${minutes(span)} only`);
  const gap = maxWorkGap(run);
  c.ok(gap.gapMs <= MAX_WORK_GAP_MS, `no agent work for ${minutes(gap.gapMs)} after ${gap.after} (limit ${minutes(MAX_WORK_GAP_MS)})`);

  const stops = events.filter((e) => ["runner.crashed", "runner.resumed", "run.paused", "run.failed", "run.stopped"].includes(e.action));
  for (const e of stops) c.problems.push(`event ${e.seq} is ${e.action}: a qualifying window runs without interruption or intervention`);
  c.ok(!existsSync(join(run.runDir, "drill.json")) && !existsSync(join(run.runDir, "drill-barrier.json")), "the run was used for a recovery drill");

  const ticks = [rec.startedAt, ...events.filter((e) => e.action === "health.tick").map((e) => e.at), rec.endedAt ?? rec.startedAt];
  let silent = 0;
  ticks.forEach((at, i) => (silent = Math.max(silent, i === 0 ? 0 : ms(at) - ms(ticks[i - 1] ?? at))));
  c.ok(silent <= MAX_WORK_GAP_MS, `no health tick for ${minutes(silent)}: the process or machine was suspended`);
  if (silent > HEALTH_WARN_MS && silent <= MAX_WORK_GAP_MS) c.warn(`no health tick for ${minutes(silent)}`);
  return c;
}

function checkDrill(run: LoadedRun, required: boolean): Check | null {
  const path = join(run.runDir, "drill.json");
  if (!existsSync(path) && !required) return null;
  const c = new Check("recovery-drill");
  if (!existsSync(path)) {
    c.problems.push("drill.json is missing");
    return c;
  }
  const drill = readJson(path);
  if (!isObject(drill) || !isObject(drill.before) || !isObject(drill.after) || !Array.isArray(drill.assertions)) {
    c.problems.push("drill.json is incomplete");
    return c;
  }
  const { before, after } = drill;
  c.ok(drill.runId === run.snapshot.run.runId, "drill.json belongs to another run");
  c.ok(drill.passed === true, "the drill did not pass");
  for (const a of drill.assertions as Json[]) c.ok(a.pass === true, `drill assertion ${String(a.name)} failed: ${String(a.detail).slice(0, 200)}`);

  // Recomputed from the before state in drill.json and the store as it is now.
  type Op = { key: string; operation: string; status: string; beginCount: number; digest: string | null };
  const current = new Map(run.journal.map((j) => [j.key, j]));
  const ops = (before.journal ?? []) as Op[];
  for (const op of ops) {
    const now = current.get(op.key);
    if (op.status !== "completed") c.ok(now?.status === "completed", `interrupted operation ${op.operation} was never completed`);
    else c.ok(now?.digest === op.digest && now?.beginCount === op.beginCount, `completed operation ${op.operation} (${op.key}) was repeated`);
  }
  c.ok(
    ops.some((op) => op.status === "completed"),
    "no operation was complete at the kill, so the drill shows no reuse",
  );
  const cases = (after.cases ?? []) as { caseId: string; phase: string }[];
  c.ok(
    same(
      cases,
      run.snapshot.cases.map(({ caseId, phase }) => ({ caseId, phase })),
    ),
    "the cases after the resume are not the stored cases",
  );
  const { controllerCrashes, controllerResumes } = interruptionsOf(run);
  c.ok(controllerCrashes === 1 && controllerResumes === 1, `${controllerCrashes} crash and ${controllerResumes} resume events, expected one each`);
  c.ok(run.snapshot.cases.length >= 3, "a drill needs at least three cases");
  return c;
}

export interface VerifyOptions {
  expect?: Expectation;
  now?: number;
}

export function verifyRun(run: LoadedRun, opts: VerifyOptions = {}): VerifyResult {
  const { run: rec, candidates } = run.snapshot;
  const reasons = notGenuine(run);
  const checks: Check[] = [];
  const guarded = (id: string, fn: () => Check | null): void => {
    try {
      const c = fn();
      if (c) checks.push(c);
    } catch (err) {
      const c = new Check(id);
      c.problems.push(`the check could not finish: ${errText(err)}`);
      checks.push(c);
    }
  };
  guarded("identity", () => checkIdentity(run));
  guarded("event-log", () => checkEvents(run));
  guarded("time", () => checkTime(run, opts.now ?? Date.now()));
  guarded("manifest-summary", () => checkManifestSummary(run));
  guarded("cases", () => checkCases(run));
  guarded("hashes", () => checkArtifacts(run));
  guarded("references", () => checkReferences(run));
  guarded("repairs-and-quality", () => checkRepairs(run, opts.expect));
  guarded("report", () => checkReport(run));
  guarded("qualifying", () => checkQualifying(run, reasons));
  // An overnight profile is held to the overnight rules even when the caller does not ask.
  if (rec.profile === "overnight" || opts.expect === "overnight") guarded("overnight", () => checkOvernight(run, reasons));
  guarded("recovery-drill", () => checkDrill(run, opts.expect === "recovery"));

  const settled = candidates.filter((x) => x.state === "quality_pending" || x.state === "ready_for_review");
  const verified = settled.every((x) => x.gate?.status === "passed" && x.gate.revision === x.candidateSha);
  return {
    runId: rec.runId,
    profile: rec.profile,
    passed: checks.every((c) => c.problems.length === 0),
    qualifying: rec.qualifying && reasons.length === 0,
    qualityStatus: settled.length === 0 ? "none" : verified ? "verified" : "unverified",
    startedAt: rec.startedAt,
    endedAt: rec.endedAt,
    elapsedMs: rec.endedAt === null ? 0 : ms(rec.endedAt) - ms(rec.startedAt),
    maxWorkGapMs: maxWorkGap(run).gapMs,
    workload: workloadOf(run),
    interruptions: interruptionsOf(run),
    checks: checks.map(({ id, problems, warnings }) => ({ id, problems, warnings })),
  };
}
