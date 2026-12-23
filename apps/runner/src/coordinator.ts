import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { SCHEMA_VERSION, TERMINAL_CASE_STATES, canonicalJson, newId, nowIso, parseRecord, sha256, Observation } from "@encore/contracts";
import type {
  Candidate,
  CaseRecord,
  CaseState,
  Capability,
  Profile,
  RunLimits,
  RunRecord,
  TargetManifestResolved,
} from "@encore/contracts";
import { readApprovedSource } from "@encore/agents";
import type { DecidedBy, Role } from "@encore/agents";
import { openRunStore, writeFileAtomic } from "@encore/state";
import type { EventInput, RunStore } from "@encore/state";
import { AgentWorkflowRunner } from "@future-agi/omega-core";
import type { AgentWorkflowCheckpoint, AgentWorkflowStreamEvent, JsonObject } from "@future-agi/omega-core";
import { buildRunConfig, configFromLimits } from "./config.ts";
import type { RunConfig } from "./config.ts";
import { publishOn } from "./deps.ts";
import type { CoordinatorDeps, DrillPoint } from "./deps.ts";
import { PausedOperationError, RunNotFoundError, SourceMismatchError } from "./errors.ts";
import { journalKey, runJournaled } from "./journaled.ts";
import type { JournalContext } from "./journaled.ts";
import { defaultManifestPath, resolveManifestLocal } from "./manifest.ts";
import { repoRoot, runsRoot as defaultRunsRoot } from "./paths.ts";
import { createTools } from "./tools.ts";
import { buildWorkflow, workflowFingerprint } from "./workflows.ts";
import type { UnitKind } from "./workflows.ts";

export type EmitInput = Omit<EventInput, "correlationId" | "fixture"> & { correlationId?: string };

const CASE_STATUS: Record<CaseState, EventInput["status"]> = {
  planned: "info",
  control: "started",
  exercising: "started",
  checking: "started",
  passed: "ok",
  reproduced: "failed",
  inconclusive: "info",
  blocked: "blocked",
};

export interface UnitSpec {
  key: string;
  kind: UnitKind;
  input: JsonObject;
}

interface ActiveUnit {
  key: string;
  fingerprint: string;
  omegaId: string | null;
  error: unknown;
}

export interface RunSummary {
  runId: string;
  runDir: string;
  status: RunRecord["status"];
}

/** Bounded concurrency; waiters with a higher priority go first, ties are FIFO. */
export class Semaphore {
  active = 0;
  private readonly waiters: { priority: number; resolve: () => void }[] = [];
  private readonly max: number;
  constructor(max: number) {
    this.max = max;
  }
  async acquire(priority = 0): Promise<() => void> {
    if (this.active >= this.max) {
      await new Promise<void>((resolve) => {
        this.waiters.push({ priority, resolve });
      });
    } else {
      this.active += 1;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      let best = -1;
      for (const [i, w] of this.waiters.entries()) if (best < 0 || w.priority > (this.waiters[best]?.priority ?? 0)) best = i;
      const next = best >= 0 ? this.waiters.splice(best, 1)[0] : undefined;
      if (next) next.resolve();
      else this.active -= 1;
    };
  }
}

export interface CoordinatorInit {
  store: RunStore;
  deps: CoordinatorDeps;
  config: RunConfig;
  resolved: TargetManifestResolved;
  runDir: string;
  env: NodeJS.ProcessEnv;
  resumed?: boolean;
}

export interface LabOpSpec {
  c: CaseRecord;
  kind: "control" | "exercise" | "replay";
  attempt: number;
  revision: "baseline" | "candidate";
  sourceDir: string;
  artifactDir: string;
  scenario: string;
  phase: string;
  candidateId?: string | null;
  /** Candidate replays go before examiner runs when labs are contended. */
  priority?: number;
  /** Called after the journal entry exists and the lab slot is held, immediately before the lab starts. */
  beforeRun?: () => void;
}

const toError = (err: unknown): Error => (err instanceof Error ? err : new Error(String(err)));
const isTerminal = (phase: CaseState): boolean => (TERMINAL_CASE_STATES as readonly CaseState[]).includes(phase);

export class Coordinator {
  readonly store: RunStore;
  readonly deps: CoordinatorDeps;
  readonly config: RunConfig;
  readonly resolved: TargetManifestResolved;
  readonly runDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly resumed: boolean;
  readonly jctx: JournalContext;

  private readonly clock: () => number;
  private readonly labSlots: Semaphore;
  private readonly active = new Map<string, ActiveUnit>();
  private readonly tools: ReturnType<typeof createTools>;
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly skippedRepairs = new Set<string>();
  private readonly abort = new AbortController();
  private target: number;
  private fatal: Error | null = null;
  private busy = 0;
  /** Wake callbacks of the idle lanes: at most one per lane, removed when its poll timer or `wake()` resolves it. */
  private readonly waiters = new Set<() => void>();
  private readonly idlePollMs: number;
  private admissionNoted = false;
  private drainExpired = false;
  /** `performance.now()` when this controller process began `runToCompletion`; health ticks report time since then. */
  private monotonicStart = performance.now();

  constructor(init: CoordinatorInit) {
    this.store = init.store;
    this.deps = init.deps;
    this.config = init.config;
    this.resolved = init.resolved;
    this.runDir = init.runDir;
    this.env = init.env;
    this.resumed = init.resumed === true;
    this.clock = init.deps.clock ?? Date.now;
    this.idlePollMs = init.deps.idlePoll?.ms ?? 50;
    this.labSlots = new Semaphore(this.config.limits.maxActiveLabs);
    this.jctx = { store: this.store, emit: (e) => this.emit(e) };
    const batches = this.store.events.after(0, Number.MAX_SAFE_INTEGER).filter((e) => e.action === "batch.started").length;
    this.target = this.isOvernight()
      ? Math.min(this.config.limits.maxCases, this.config.casesPerBatch * (1 + batches))
      : this.config.limits.maxCases;
    this.deps.modelHooks?.bind(this.store, this.config.limits.modelCallBudget, (e) => this.emit(e));
    this.tools = createTools(this);
    const registry = this.deps.omega.runtime.tools;
    for (const def of Object.values(this.tools)) {
      registry.unregister(def.name);
      registry.register(def);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Shared helpers used by the workflow tools
  // ---------------------------------------------------------------------------------------------

  run(): RunRecord {
    const run = this.store.runs.get();
    if (!run) throw new Error("run record is missing");
    return run;
  }

  emit(e: EmitInput) {
    return this.store.events.append({ ...e, correlationId: e.correlationId ?? this.run().runId, fixture: this.deps.fixture });
  }

  /**
   * Call when an agent decision is recorded. One that the real model did not make disqualifies the run for good:
   * `qualifying` only ever goes from true to false, and the first such change is reported once.
   */
  noteDecision(role: Role, decidedBy: DecidedBy, fallbackReason: string | null): void {
    if (decidedBy === "model" || !this.run().qualifying) return;
    this.store.transaction(() => {
      this.store.runs.update({ qualifying: false });
      this.emit({
        actor: "controller",
        action: "run.disqualified",
        status: "info",
        detail: { reason: "policy fallback", role, fallbackReason },
      });
    });
  }

  now(): string {
    return nowIso(this.clock);
  }

  caseDir(caseId: string): string {
    return join(this.runDir, "cases", caseId);
  }

  rel(path: string): string {
    return relative(this.runDir, path).split("\\").join("/");
  }

  noteToolError(unitKey: string, err: unknown): void {
    const unit = this.active.get(unitKey);
    if (unit && unit.error === null) unit.error = err;
  }

  /** Manifest-declared files the Scout may cite (existing regular files only). */
  sourceRefs(): string[] {
    const m = this.resolved.manifest;
    const allow = [m.entry.worker, m.entry.api, ...m.editablePaths];
    const refs: string[] = [];
    for (const relPath of allow) {
      try {
        readApprovedSource({ sourceDir: this.resolved.sourceDir, relPath, allow, maxBytes: 1 });
        refs.push(relPath);
      } catch {
        // not a regular file in this checkout
      }
    }
    return refs;
  }

  publishEnabled(): boolean {
    return publishOn(this.env);
  }

  /** Every case transition goes through the store state machine and is reported once. */
  moveCase(caseId: string, to: CaseState, reason: string): CaseRecord {
    const before = this.store.cases.get(caseId);
    if (!before) throw new Error(`unknown case ${caseId}`);
    if (before.phase === to) return before;
    const after = this.store.cases.transition(caseId, to, reason);
    this.emit({
      actor: "controller",
      action: `case.${to}`,
      status: CASE_STATUS[to],
      caseId,
      correlationId: caseId,
      detail: { from: before.phase, reason: reason.slice(0, 500) },
    });
    return after;
  }

  /** Drill-only barrier: fires at most once per run and only when ENCORE_DRILL_BARRIER names the point. */
  barrier(point: DrillPoint, info: Record<string, unknown> = {}): void {
    if (!this.deps.barrier || this.env.ENCORE_DRILL_BARRIER !== point) return;
    const marker = join(this.runDir, "drill-barrier.fired");
    if (existsSync(marker)) return;
    writeFileAtomic(marker, `${point}\n`);
    this.deps.barrier(point, { runId: this.run().runId, ...info });
  }

  /** One lab execution under the effect journal: executed once per key, reconciled after a crash. */
  async labOp(spec: LabOpSpec): Promise<Observation> {
    const { c, kind, attempt, revision } = spec;
    const op = { scenario: spec.scenario, phase: spec.phase, operation: `lab.runCase.${kind}`, attempt };
    // Neither the key (journalKey hashes the run's baseSha) nor the intent below includes c.sourceSha, so passing a case
    // with the candidate's SHA keeps the operation key that resume looks up.
    const key = journalKey(this.store, op);
    const record: CaseRecord = { ...c, attempt, revision, candidateId: spec.candidateId ?? c.candidateId };
    const obs = await runJournaled<Observation>(
      this.jctx,
      {
        ...op,
        intent: { caseId: c.caseId, kind, revision, attempt },
        caseId: c.caseId,
        candidateId: spec.candidateId ?? null,
        actor: "lab",
      },
      async () => {
        const release = await this.labSlots.acquire(spec.priority ?? 0);
        try {
          this.store.counters.incr("labExecutions");
          spec.beforeRun?.();
          mkdirSync(spec.artifactDir, { recursive: true });
          const o = await this.deps.lab.runCase({
            runId: this.run().runId,
            caseRecord: record,
            kind,
            sourceDir: spec.sourceDir,
            artifactDir: spec.artifactDir,
            signal: this.abort.signal,
          });
          for (const b of o.barrierEvents) {
            this.emit({
              actor: "lab",
              action: "barrier.reached",
              status: "info",
              caseId: c.caseId,
              correlationId: c.caseId,
              detail: { hook: b.hook, kind, attempt },
            });
            if (b.exitObserved) {
              this.emit({
                actor: "lab",
                action: "worker.stopped",
                status: "info",
                caseId: c.caseId,
                correlationId: c.caseId,
                detail: { hook: b.hook, workerPid: b.workerPid },
              });
            }
          }
          this.emit({
            actor: "lab",
            action: "lab.executed",
            status: o.verdict === "fail" ? "failed" : o.verdict === "blocked" ? "blocked" : "ok",
            caseId: c.caseId,
            correlationId: c.caseId,
            detail: { kind, attempt, revision, verdict: o.verdict, reason: o.verdictReason.slice(0, 300) },
          });
          return o;
        } finally {
          release();
        }
      },
      async () => {
        const file = join(spec.artifactDir, `observation-${kind}-${attempt}.json`);
        try {
          const o = parseRecord(Observation, JSON.parse(readFileSync(file, "utf8")));
          if (o.caseId === c.caseId && o.kind === kind && o.attempt === attempt && o.revision === revision)
            return { kind: "completed", result: o };
        } catch {
          // no valid durable observation: run again
        }
        return { kind: "retry", reason: "no durable observation file for this attempt" };
      },
    );
    return this.store.observations.put(obs, key);
  }

  // ---------------------------------------------------------------------------------------------
  // Workflow units
  // ---------------------------------------------------------------------------------------------

  private async onWorkflowEvent(unit: ActiveUnit, e: AgentWorkflowStreamEvent): Promise<void> {
    if (unit.omegaId === null && e.workflowRunId) {
      unit.omegaId = e.workflowRunId;
      this.store.workflows.setOmegaRunId(unit.key, e.workflowRunId);
    }
    const cp = e.kind === "workflow.checkpointed" ? e.checkpoint : undefined;
    if (!cp || (cp.phase !== "after_superstep" && cp.phase !== "finished")) return;
    const step = `${unit.key}#${cp.superstep}:${cp.completedNodeIds.at(-1) ?? "start"}`;
    const saved = this.store.checkpoints.save({
      workflowKey: unit.key,
      workflowFingerprint: unit.fingerprint,
      step,
      checkpoint: cp,
      beforeCommit: () => {
        // The checkpoint drill is about not repeating completed work, so it waits until some case is finished.
        if (this.env.ENCORE_DRILL_BARRIER === "checkpoint" && this.store.cases.list().some((c) => isTerminal(c.phase)))
          this.barrier("checkpoint", { workflowKey: unit.key, step });
      },
    });
    this.emit({
      actor: "controller",
      action: "checkpoint.saved",
      status: "ok",
      correlationId: unit.key,
      detail: { generation: saved.generation, step, phase: cp.phase, workflowKey: unit.key },
    });
  }

  /** Run one Omega workflow unit to completion, or resume it from its newest checkpoint. */
  async runUnit(spec: UnitSpec, opts: { resume?: boolean } = {}): Promise<void> {
    const existing = this.store.workflows.get(spec.key);
    if (existing && existing.status !== "running") {
      if (!opts.resume || existing.status === "succeeded") return;
      this.store.workflows.finish(spec.key, "running", null);
    }
    this.store.workflows.start(spec.key, spec.kind, spec.input);
    const built = buildWorkflow(spec.kind, this.tools, this.deps.omega);
    const unit: ActiveUnit = { key: spec.key, fingerprint: built.fingerprint, omegaId: null, error: null };
    this.active.set(spec.key, unit);
    const runner = new AgentWorkflowRunner({
      runtime: this.deps.omega.runtime,
      agents: built.agents,
      onEvent: (e) => this.onWorkflowEvent(unit, e),
    });
    try {
      const loaded = opts.resume ? this.store.checkpoints.loadLatest(spec.key, built.fingerprint) : null;
      const cp = loaded ? (loaded.checkpoint as AgentWorkflowCheckpoint) : null;
      if (loaded?.fellBack) {
        this.emit({
          actor: "controller",
          action: "checkpoint.fallback",
          status: "info",
          correlationId: spec.key,
          detail: { workflowKey: spec.key, generation: loaded.generation, reason: "the newer generation failed verification" },
        });
      }
      if (cp?.phase === "finished") {
        this.store.workflows.finish(spec.key, "succeeded", { resumedFrom: "finished checkpoint" });
        return;
      }
      const out = cp
        ? await runner.resume(built.workflow, { input: cp.state.input ?? null }, { checkpoint: cp })
        : await runner.run(built.workflow, { input: spec.input });
      if (unit.error !== null) throw unit.error;
      if (out.status !== "succeeded")
        throw new Error(`workflow ${spec.key} ended ${out.status}: ${JSON.stringify(out.output).slice(0, 300)}`);
      this.store.workflows.finish(spec.key, "succeeded", { omegaRunId: out.id });
    } catch (err) {
      if (this.drainExpired) {
        this.store.workflows.finish(spec.key, "paused", { reason: "drain grace expired" });
        return;
      }
      const error = toError(err);
      this.store.workflows.finish(spec.key, error instanceof PausedOperationError ? "paused" : "failed", {
        error: error.message.slice(0, 500),
      });
      throw error;
    } finally {
      this.active.delete(spec.key);
    }
  }

  /** Resume every workflow unit a previous process did not finish: still running, failed or paused. */
  private async recoverUnits(): Promise<void> {
    for (const row of unfinishedUnits(this.store)) {
      if (this.drainExpired) return;
      await this.runUnit({ key: row.workflowKey, kind: row.kind as UnitKind, input: row.input as JsonObject }, { resume: true });
    }
    if (!this.drainExpired) this.closeUnownedCandidates();
  }

  /**
   * The Scout waits for every open candidate. After recovery only the Maintainer can still move one, so a candidate that it
   * would not pick up has no owner: it goes to a person instead of blocking the run.
   */
  private closeUnownedCandidates(): void {
    if (!this.deps.repair) return;
    for (const c of this.store.candidates.list()) {
      if (c.state !== "proposed" && c.state !== "editing" && c.state !== "replaying") continue;
      const startable = c.state === "proposed" ? c.attempt === 1 : c.state === "editing" && c.attempt === 2;
      if (startable && !this.store.workflows.get(`repair:${c.candidateId}:${c.attempt}`)) continue;
      const reason = `no workflow unit owns this repair, which stopped in ${c.state}`;
      this.store.candidates.transition(c.candidateId, "needs_human", reason, c.attempt);
      this.store.findings.update(c.findingId, { status: "needs-human" });
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Scheduling
  // ---------------------------------------------------------------------------------------------

  private isOvernight(): boolean {
    return this.run().profile === "overnight";
  }

  private deadlinePassed(): boolean {
    const deadline = this.run().deadline;
    return deadline !== null && Date.parse(deadline) <= this.clock();
  }

  private plannedCount(): number {
    return this.store.workflows.list().filter((w) => w.kind === "scout").length;
  }

  private waitingCount(): number {
    return this.store.cases.list().filter((c) => c.phase === "planned").length;
  }

  private admissionOpen(): boolean {
    return !this.deadlinePassed() && this.plannedCount() < this.config.limits.maxCases;
  }

  private verificationWaiting(): boolean {
    if (!this.deps.repair) return false;
    return this.store.candidates.list().some((c) => c.state === "proposed" || c.state === "editing" || c.state === "replaying");
  }

  private scoutHasWork(): boolean {
    return (
      this.admissionOpen() &&
      this.plannedCount() < this.target &&
      this.waitingCount() < this.config.limits.maxWaitingCases &&
      !this.verificationWaiting()
    );
  }

  private nextExaminerWork(): { kind: "examine" | "analyze"; caseId: string } | null {
    for (const c of this.store.cases.list()) {
      if (c.phase === "planned" && !this.store.workflows.get(`examine:${c.caseId}`)) return { kind: "examine", caseId: c.caseId };
      if ((c.phase === "reproduced" || c.phase === "inconclusive") && !this.store.workflows.get(`analyze:${c.caseId}`)) {
        return { kind: "analyze", caseId: c.caseId };
      }
    }
    return null;
  }

  private repairLimitReached(): boolean {
    const { maxRepairs } = this.config.limits;
    return maxRepairs !== undefined && this.store.candidates.list().length >= maxRepairs;
  }

  private nextMaintainerWork():
    { kind: "attempt"; candidateId: string; findingId: string; attempt: number } | { kind: "create"; findingId: string } | null {
    if (!this.deps.repair) return null;
    for (const cand of this.store.candidates.list()) {
      if (cand.state === "proposed" && !this.store.workflows.get(`repair:${cand.candidateId}:1`)) {
        return { kind: "attempt", candidateId: cand.candidateId, findingId: cand.findingId, attempt: 1 };
      }
      if (cand.state === "editing" && cand.attempt === 2 && !this.store.workflows.get(`repair:${cand.candidateId}:2`)) {
        return { kind: "attempt", candidateId: cand.candidateId, findingId: cand.findingId, attempt: 2 };
      }
    }
    if (this.repairLimitReached()) return null;
    for (const f of this.store.findings.list()) {
      if (f.status === "open" && f.reproductions >= 2 && this.store.candidates.list(f.findingId).length === 0) {
        return { kind: "create", findingId: f.findingId };
      }
    }
    return null;
  }

  private isFinished(): boolean {
    return !this.admissionOpen() && !this.scoutHasWork() && !this.nextExaminerWork() && !this.nextMaintainerWork() && this.busy === 0;
  }

  private noteAdmission(): void {
    if (this.admissionNoted || this.admissionOpen()) return;
    // A Scout admitted before the close still proposes its plan; the event must come after it.
    if ([...this.active.keys()].some((key) => key.startsWith("scout:"))) return;
    this.admissionNoted = true;
    this.emit({
      actor: "controller",
      action: "admission.closed",
      status: "info",
      detail: { reason: this.deadlinePassed() ? "deadline" : "target reached", planned: this.plannedCount() },
    });
  }

  private async scoutStep(): Promise<boolean> {
    if (!this.scoutHasWork()) return false;
    const ordinal = this.plannedCount();
    const caseId = newId("case", this.clock);
    const seed = this.run().seed + ordinal;
    await this.runUnit({ key: `scout:${caseId}`, kind: "scout", input: { caseId, ordinal, seed } });
    return true;
  }

  private async examinerStep(): Promise<boolean> {
    const work = this.nextExaminerWork();
    if (!work) return false;
    if (work.kind === "examine") {
      await this.runUnit({ key: `examine:${work.caseId}`, kind: "examine", input: { caseId: work.caseId } });
    }
    const after = this.store.cases.get(work.caseId);
    if (after && (after.phase === "reproduced" || after.phase === "inconclusive")) {
      await this.runUnit({ key: `analyze:${work.caseId}`, kind: "analyze", input: { caseId: work.caseId } });
    }
    return true;
  }

  private noteSkippedRepairs(): void {
    if (this.deps.repair && !this.repairLimitReached()) return;
    const reason = this.deps.repair ? "the repair limit of this run is reached" : "repair capability is unavailable in this build";
    for (const f of this.store.findings.list()) {
      if (f.reproductions < 2 || this.skippedRepairs.has(f.findingId) || this.store.candidates.list(f.findingId).length > 0) continue;
      this.skippedRepairs.add(f.findingId);
      this.emit({
        actor: "maintainer",
        action: "repair.skipped",
        status: "skipped",
        findingId: f.findingId,
        correlationId: f.findingId,
        detail: { capability: "repair", reason },
      });
    }
  }

  private newCandidate(findingId: string): Candidate {
    const run = this.run();
    return this.store.candidates.put({
      schemaVersion: SCHEMA_VERSION,
      runId: run.runId,
      at: this.now(),
      correlationId: findingId,
      candidateId: newId("cand", this.clock),
      findingId,
      attempt: 1,
      state: "proposed",
      transitions: [],
      parentSha: run.baseSha,
      candidateSha: null,
      branch: null,
      patchHash: null,
      patchPath: null,
      changedFiles: [],
      linesChanged: 0,
      editor: { tool: "tirion", sessionId: null, exitCode: null, outcome: null, durationMs: null, summary: null },
      policyViolations: [],
      regressionTest: { path: null, failsOnBaseline: null, passesOnCandidate: null },
      verification: [],
      gate: null,
      gateHistory: [],
      prUrl: null,
      limitations: [],
      recommendedAction: null,
    });
  }

  private async maintainerStep(): Promise<boolean> {
    this.noteSkippedRepairs();
    const work = this.nextMaintainerWork();
    if (!work) return false;
    let candidateId: string;
    let findingId: string;
    let attempt = 1;
    if (work.kind === "create") {
      const cand = this.newCandidate(work.findingId);
      candidateId = cand.candidateId;
      findingId = cand.findingId;
    } else {
      ({ candidateId, findingId, attempt } = work);
    }
    await this.runUnit({ key: `repair:${candidateId}:${attempt}`, kind: "repair", input: { candidateId, findingId, attempt } });
    return true;
  }

  private async lane(step: () => Promise<boolean>): Promise<void> {
    while (!this.fatal) {
      this.noteAdmission();
      let progressed = false;
      this.busy += 1;
      let failed = false;
      try {
        progressed = await step();
      } catch (err) {
        failed = true;
        if (!this.drainExpired) this.fatal ??= toError(err);
      } finally {
        this.busy -= 1;
        // Wake the other lanes only after real progress or a failure. An idle lane that woke the others would
        // ping-pong with them forever in microtasks and starve timers and I/O.
        if (progressed || failed) this.wake();
      }
      if (this.fatal || this.drainExpired) return;
      if (progressed) continue;
      if (this.isFinished()) return;
      await this.idleWait();
    }
  }

  /** Resolves after the poll interval or at the next `wake()`, whichever comes first. */
  private idleWait(): Promise<void> {
    return new Promise<void>((resolve) => {
      const waiter = (): void => {
        clearTimeout(timer);
        this.waiters.delete(waiter);
        resolve();
      };
      const timer = setTimeout(waiter, this.idlePollMs);
      this.waiters.add(waiter);
      this.deps.idlePoll?.onWait?.(this.waiters.size);
    });
  }

  private wake(): void {
    const waiting = [...this.waiters];
    this.waiters.clear();
    for (const waiter of waiting) waiter();
  }

  // ---------------------------------------------------------------------------------------------
  // Timers: lease heartbeat, health, overnight batches, drain deadline
  // ---------------------------------------------------------------------------------------------

  private startTimers(): void {
    const every = (ms: number, fn: () => void): void => {
      const t = setInterval(() => {
        try {
          fn();
        } catch (err) {
          this.fatal ??= toError(err);
          this.wake();
        }
      }, ms);
      t.unref();
      this.timers.push(t);
    };
    every(Math.max(10, Math.floor(this.config.leaseTtlMs / 3)), () => void this.store.lease.heartbeat());
    every(this.config.healthIntervalMs, () => this.healthTick());
    if (this.isOvernight()) {
      every(this.config.batchIntervalMs, () => {
        if (
          !this.admissionOpen() ||
          this.waitingCount() >= this.config.limits.maxWaitingCases ||
          this.target >= this.config.limits.maxCases
        )
          return;
        this.target = Math.min(this.config.limits.maxCases, this.target + this.config.casesPerBatch);
        this.emit({
          actor: "controller",
          action: "batch.started",
          status: "started",
          detail: { target: this.target, planned: this.plannedCount() },
        });
        this.wake();
      });
    }
    const deadline = this.run().deadline;
    if (deadline !== null) {
      const ms = Math.max(0, Date.parse(deadline) - this.clock()) + this.config.drainGraceMs;
      const t = setTimeout(() => {
        if (this.isFinished()) return;
        this.drainExpired = true;
        this.abort.abort();
        this.wake();
      }, ms);
      t.unref();
      this.timers.push(t);
    }
  }

  private stopTimers(): void {
    for (const t of this.timers) {
      clearInterval(t);
      clearTimeout(t);
    }
    this.timers.length = 0;
  }

  private healthTick(): void {
    const byPhase: Record<string, number> = {};
    for (const c of this.store.cases.list()) byPhase[c.phase] = (byPhase[c.phase] ?? 0) + 1;
    const counters = this.store.counters.get();
    this.emit({
      actor: "health",
      action: "health.tick",
      status: "info",
      detail: {
        ...Object.fromEntries(Object.entries(byPhase).map(([k, v]) => [`cases_${k}`, v])),
        waiting: this.waitingCount(),
        activeLabs: this.labSlots.active,
        modelCalls: counters.modelCalls ?? 0,
        budgetRemaining: Math.max(0, this.config.limits.modelCallBudget - (counters.modelCalls ?? 0)),
        // The wall clock can be moved; this cannot. A resumed controller starts a new monotonic clock, told apart by its pid.
        monotonicMs: Math.max(0, performance.now() - this.monotonicStart),
        controllerPid: process.pid,
      },
    });
  }

  /**
   * Add the run's end, elapsed time, workload and interruptions to manifest.json, keeping every field already there.
   * The names and counting rules are those of scripts/evidence (workloadOf, interruptionsOf).
   */
  private writeManifestSummary(): void {
    const file = join(this.runDir, "manifest.json");
    const existing = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const snap = this.store.snapshot();
    const { startedAt, endedAt } = snap.run;
    if (endedAt === null) return;
    const count = (action: string): number => snap.events.filter((e) => e.action === action).length;
    const next = {
      ...existing,
      endedAt,
      elapsedMs: Date.parse(endedAt) - Date.parse(startedAt),
      workload: {
        cases: snap.cases.length,
        labExecutions: snap.observations.length,
        modelCalls: snap.counters.modelCalls,
        // The sum of the candidates' attempt numbers, as the evidence verifier counts them.
        repairAttempts: snap.candidates.reduce((n, c) => n + c.attempt, 0),
      },
      interruptions: {
        workerStops: count("worker.stopped"),
        controllerResumes: count("runner.resumed"),
      },
    };
    writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
  }

  // ---------------------------------------------------------------------------------------------
  // Run lifecycle
  // ---------------------------------------------------------------------------------------------

  async runToCompletion(): Promise<RunSummary> {
    const run = this.run();
    this.monotonicStart = performance.now();
    this.startTimers();
    try {
      if (run.status === "completed") {
        // Repeated delivery of a finished run does nothing; only an interrupted report is finished.
        if (this.reportPending()) {
          // A crash between the summary and the report: write both again (both writes are idempotent).
          this.writeManifestSummary();
          await this.writeReport();
        }
        return this.summary();
      }
      if (this.resumed) await this.recoverUnits();
      await Promise.all([this.lane(() => this.scoutStep()), this.lane(() => this.examinerStep()), this.lane(() => this.maintainerStep())]);
      if (this.fatal) throw this.fatal;
      // When the drain expired under a running Scout, its lane exited without noting the close.
      this.noteAdmission();
      if (this.drainExpired) {
        for (const w of this.store.workflows.list({ status: "running" }))
          this.store.workflows.finish(w.workflowKey, "paused", { reason: "drain grace expired" });
        this.store.runs.update({ status: "stopped", endedAt: this.now() });
        this.emit({
          actor: "controller",
          action: "run.stopped",
          status: "info",
          detail: { reason: "drain grace expired; report is partial" },
        });
      } else {
        this.store.runs.update({ status: "completed", endedAt: this.now() });
        this.emit({ actor: "controller", action: "run.completed", status: "ok", detail: { cases: this.store.cases.list().length } });
      }
      this.writeManifestSummary();
      await this.writeReport();
      return this.summary();
    } catch (err) {
      const error = toError(err);
      try {
        const paused = error instanceof PausedOperationError;
        this.store.runs.update({ status: paused ? "paused" : "failed" });
        this.emit({
          actor: "controller",
          action: paused ? "run.paused" : "run.failed",
          status: paused ? "blocked" : "failed",
          detail: { reason: error.message.slice(0, 500) },
        });
      } catch {
        // a stale writer cannot record anything; the new owner will
      }
      throw error;
    } finally {
      this.stopTimers();
      try {
        this.store.lease.release();
      } catch {
        // lost the lease already
      }
    }
  }

  private summary(): RunSummary {
    const run = this.run();
    return { runId: run.runId, runDir: this.runDir, status: run.status };
  }

  /** True while this build can write a report and has not durably written one for the run. */
  reportPending(): boolean {
    return this.deps.report !== null && !this.store.journal.list().some((e) => e.operation === "report.write" && e.status === "completed");
  }

  private async writeReport(): Promise<void> {
    const report = this.deps.report;
    if (!report) {
      this.emit({
        actor: "report",
        action: "report.skipped",
        status: "skipped",
        detail: { capability: "report", reason: "report capability is unavailable in this build" },
      });
      return;
    }
    await runJournaled(
      this.jctx,
      {
        scenario: "run",
        phase: "report",
        operation: "report.write",
        attempt: 1,
        intent: { files: ["report.json", "report.md", "report.html"] },
        actor: "report",
      },
      async () => {
        const snapshot = this.store.snapshot();
        const record = report.buildReport(snapshot);
        writeFileAtomic(join(this.runDir, "report.json"), report.renderJson(record));
        this.barrier("report", { file: "report.json" });
        writeFileAtomic(join(this.runDir, "report.md"), report.renderMarkdown(record));
        writeFileAtomic(join(this.runDir, "report.html"), report.renderHtml(record));
        const morning = report.renderMorning?.(snapshot, record);
        if (morning) {
          writeFileAtomic(join(this.runDir, "morning.md"), morning.md);
          writeFileAtomic(join(this.runDir, "morning.html"), morning.html);
        }
        return { files: ["report.json", "report.md", "report.html"], partial: record.partial };
      },
      async () => ({ kind: "retry", reason: "report files are rewritten atomically" }),
    );
    this.emit({ actor: "report", action: "report.written", status: "ok", detail: { files: "report.json,report.md,report.html" } });
  }
}

// -------------------------------------------------------------------------------------------------
// Run creation and resume
// -------------------------------------------------------------------------------------------------

export interface CreateRunOptions {
  profile: Profile;
  seed: number;
  manifestPath?: string;
  durationMs?: number;
  deps: CoordinatorDeps;
  runsRoot?: string;
  env?: NodeJS.ProcessEnv;
  target?: string;
  /** Overrides applied on top of the profile limits (tests, CLI flags). */
  limits?: Partial<RunLimits>;
  leaseTtlMs?: number;
  /** Printed to stdout by the CLI as soon as the run exists. */
  json?: boolean;
}

export interface CreatedRun {
  runId: string;
  runDir: string;
  store: RunStore;
  coordinator: Coordinator;
}

function versionOf(path: string): string {
  try {
    return String((JSON.parse(readFileSync(path, "utf8")) as { version?: unknown }).version ?? "unknown");
  } catch {
    return "unknown";
  }
}

function capabilitiesFor(deps: CoordinatorDeps): Capability[] {
  const ready = (name: string, detail: string): Capability => ({ name, status: "ready", detail, fix: null });
  const missing = (name: string, detail: string, fix: string): Capability => ({ name, status: "unavailable", detail, fix });
  return [
    deps.omega.capability,
    deps.fixture
      ? {
          name: "lab",
          status: "degraded",
          detail: "FIXTURE lab: development and test only, never qualifying.",
          fix: "Run with the real lab for a qualifying run.",
        }
      : ready("lab", "lab adapter attached"),
    deps.repair
      ? ready("repair", "repair worker attached")
      : missing("repair", "repair is not available in this build; findings stay open", "Install the repair package."),
    deps.gate
      ? ready("gate", "quality gate checker attached")
      : missing("gate", "no quality gate checker; gate evidence is unavailable", "Configure the Sonar gate."),
    deps.report
      ? ready("report", "report builder attached")
      : missing("report", "report is not available in this build; no report is written", "Install the report package."),
  ];
}

/** Create the run: identity, directory, lease, run row, manifest.json and `run.started`. Cheap; the work happens in `runToCompletion`. */
export async function createRun(opts: CreateRunOptions): Promise<CreatedRun> {
  const env = opts.env ?? process.env;
  const clock = opts.deps.clock ?? Date.now;
  const manifestPath = opts.manifestPath ?? defaultManifestPath(opts.target ?? "checkout");
  const resolved = await (opts.deps.resolveManifest ?? resolveManifestLocal)(manifestPath);
  const config = buildRunConfig(opts.profile, {
    env,
    ...(opts.durationMs === undefined ? {} : { durationMs: opts.durationMs }),
    ...(opts.limits ? { limits: opts.limits } : {}),
    ...(opts.leaseTtlMs === undefined ? {} : { leaseTtlMs: opts.leaseTtlMs }),
  });
  const runId = newId("run", clock);
  const root = opts.runsRoot ?? defaultRunsRoot(env);
  const runDir = join(root, runId);
  const store = openRunStore(runDir, { clock });
  try {
    store.lease.acquire({ owner: `controller:${process.pid}:${randomBytes(4).toString("hex")}`, ttlMs: config.leaseTtlMs });
    const startedMs = clock();
    const deadline = config.limits.durationMs === undefined ? null : new Date(startedMs + config.limits.durationMs).toISOString();
    store.runs.create({
      schemaVersion: SCHEMA_VERSION,
      runId,
      at: nowIso(clock),
      correlationId: runId,
      baseSha: resolved.sourceSha,
      manifestDigest: resolved.digest,
      target: resolved.manifest.name,
      profile: opts.profile,
      seed: opts.seed,
      startedAt: new Date(startedMs).toISOString(),
      deadline,
      endedAt: null,
      modelProfile: opts.deps.omega.modelProfile,
      qualifying: opts.deps.omega.qualifying && !opts.deps.fixture,
      limits: config.limits,
      status: "running",
      omegaRunIds: [],
      leaseGeneration: 0,
    });
    for (const c of capabilitiesFor(opts.deps)) store.capabilities.set(c);
    const root0 = repoRoot();
    writeFileAtomic(
      join(runDir, "manifest.json"),
      `${JSON.stringify(
        {
          runId,
          versions: {
            node: process.version,
            omegaCore: versionOf(join(root0, "node_modules", "@future-agi", "omega-core", "package.json")),
            encore: versionOf(join(root0, "package.json")),
          },
          sourceSha: resolved.sourceSha,
          manifestDigest: resolved.digest,
          configDigest: sha256(canonicalJson({ limits: config.limits, profile: opts.profile, seed: opts.seed })),
          startedAt: new Date(startedMs).toISOString(),
          profile: opts.profile,
          seed: opts.seed,
          lab: opts.deps.labKind ?? (opts.deps.fixture ? "fixture" : "real"),
          manifestPath: resolved.manifestPath,
          model: opts.deps.omega.modelProfile,
          target: resolved.manifest.name,
        },
        null,
        2,
      )}\n`,
    );
    const coordinator = new Coordinator({ store, deps: opts.deps, config, resolved, runDir, env });
    coordinator.emit({
      actor: "controller",
      action: "run.started",
      status: "started",
      correlationId: runId,
      detail: {
        profile: opts.profile,
        seed: opts.seed,
        target: resolved.manifest.name,
        model: opts.deps.omega.modelProfile,
        qualifying: opts.deps.omega.qualifying && !opts.deps.fixture,
        maxCases: config.limits.maxCases,
      },
    });
    return { runId, runDir, store, coordinator };
  } catch (err) {
    store.close();
    throw err;
  }
}

export type StartRunOptions = CreateRunOptions;

export async function startRun(opts: StartRunOptions): Promise<CreatedRun & RunSummary> {
  const created = await createRun(opts);
  const summary = await created.coordinator.runToCompletion();
  return { ...created, ...summary };
}

export interface ResumeRunOptions {
  runId: string;
  deps: CoordinatorDeps;
  runsRoot?: string;
  env?: NodeJS.ProcessEnv;
  leaseTtlMs?: number;
}

export interface ResumedRun {
  runId: string;
  runDir: string;
  store: RunStore;
  coordinator: Coordinator;
}

/** Units that a resume must run again. A failed or paused unit continues from its newest checkpoint, as a killed one does. */
function unfinishedUnits(store: RunStore) {
  return store.workflows.list().filter((w) => w.status !== "succeeded");
}

/** Open an existing run, take its lease and verify it is the same source and manifest. Does not run any work. */
export async function prepareResume(opts: ResumeRunOptions): Promise<ResumedRun> {
  const env = opts.env ?? process.env;
  const clock = opts.deps.clock ?? Date.now;
  const root = opts.runsRoot ?? defaultRunsRoot(env);
  const runDir = join(root, opts.runId);
  if (!existsSync(join(runDir, "state.sqlite"))) throw new RunNotFoundError(`run ${opts.runId} not found in ${root}`);
  const store = openRunStore(runDir, { clock });
  try {
    const run0 = store.runs.get();
    if (!run0) throw new RunNotFoundError(`run ${opts.runId} has no run record`);
    let recorded: { manifestPath?: string; sourceSha?: string; manifestDigest?: string } = {};
    try {
      recorded = JSON.parse(readFileSync(join(runDir, "manifest.json"), "utf8")) as typeof recorded;
    } catch {
      // the run record in the database is still checked below
    }
    if (
      (recorded.sourceSha !== undefined && recorded.sourceSha !== run0.baseSha) ||
      (recorded.manifestDigest !== undefined && recorded.manifestDigest !== run0.manifestDigest)
    ) {
      throw new SourceMismatchError("manifest.json records another source revision or manifest digest than the run record");
    }
    const resolved = await (opts.deps.resolveManifest ?? resolveManifestLocal)(recorded.manifestPath ?? defaultManifestPath(run0.target));
    if (resolved.sourceSha !== run0.baseSha || resolved.digest !== run0.manifestDigest) {
      throw new SourceMismatchError(
        `source or manifest changed since the run started (run ${run0.baseSha.slice(0, 12)}/${run0.manifestDigest.slice(0, 19)}, now ${resolved.sourceSha.slice(0, 12)}/${resolved.digest.slice(0, 19)})`,
      );
    }
    // Refuse before anything is recorded: a unit whose checkpoints cannot be trusted must stay as it is, not turn "failed".
    for (const row of run0.status === "completed" ? [] : unfinishedUnits(store)) {
      store.checkpoints.loadLatest(row.workflowKey, workflowFingerprint(row.kind as UnitKind));
    }
    const lease = store.lease.acquire({
      owner: `controller:${process.pid}:${randomBytes(4).toString("hex")}`,
      ttlMs: opts.leaseTtlMs ?? 15_000,
    });
    const config = configFromLimits(run0.limits, { env, ...(opts.leaseTtlMs === undefined ? {} : { leaseTtlMs: opts.leaseTtlMs }) });
    const coordinator = new Coordinator({ store, deps: opts.deps, config, resolved, runDir, env, resumed: true });
    // A run killed while its report was being written is already "completed" but was still interrupted.
    if (run0.status !== "completed" || coordinator.reportPending()) {
      const lastSeq = store.events.lastSeq();
      if (run0.status !== "stopped" && run0.status !== "paused" && run0.status !== "failed") {
        coordinator.emit({
          actor: "controller",
          action: "runner.crashed",
          status: "crashed",
          detail: { lastSeq, previousStatus: run0.status, generation: lease.generation },
        });
      }
      store.counters.incr("resumes");
      const checkpoint = store.checkpoints.list().at(-1);
      const unfinished = run0.status === "completed" ? undefined : unfinishedUnits(store)[0];
      coordinator.emit({
        actor: "controller",
        action: "runner.resumed",
        status: "resumed",
        detail: {
          checkpointGeneration: checkpoint?.generation ?? null,
          lastDurableStep: checkpoint?.step ?? null,
          reusedOperations: store.counters.get().reusedOperations ?? 0,
          nextAction: unfinished
            ? `resume ${unfinished.workflowKey}`
            : run0.status === "completed"
              ? "write the report"
              : "continue scheduling",
        },
      });
      if (run0.status !== "completed") store.runs.update({ status: "running" });
    }
    return { runId: run0.runId, runDir, store, coordinator };
  } catch (err) {
    store.close();
    throw err;
  }
}

export async function resumeRun(opts: ResumeRunOptions): Promise<ResumedRun & RunSummary> {
  const prepared = await prepareResume(opts);
  const summary = await prepared.coordinator.runToCompletion();
  return { ...prepared, ...summary };
}
