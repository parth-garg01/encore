import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Redis } from "ioredis";
import pg from "pg";
import { CaseRecord, Observation, nowIso, redact, sha256 } from "@encore/contracts";
import type { OrderInput, TargetManifest } from "@encore/contracts";
import { startBarrierServer } from "./barrier.ts";
import type { BarrierHold, BarrierServer } from "./barrier.ts";
import { collectEvidence, emptyEvidence, openQueueObserver, withTimeout } from "./evidence.ts";
import type { Evidence, ObservedJob, QueueObserver } from "./evidence.ts";
import { createEventLog } from "./events.ts";
import type { LabEvent, LabEventDetail } from "./events.ts";
import { checkInvariants, conflictingInputs, decideVerdict, expectedCounts, referenceInputs } from "./invariants.ts";
import type { InvariantReport, SubmissionResult } from "./invariants.ts";
import { killVerified, spawnManaged, stopManaged, verifyIdentity } from "./processes.ts";
import type { Labels, ManagedProcess, ReadyLine } from "./processes.ts";
import { createDatabase, databaseName, dropDatabase } from "./services.ts";

export interface CaseServices {
  pgAdminUrl: string;
  redisUrl: string;
  versions: Record<string, string>;
}

export interface TestFaults {
  /** Test-only: called after each lab event; may e.g. pause Redis or stop Postgres. Never used in qualifying runs. */
  onEvent?: (e: LabEvent, ctx: { databaseUrl: string; redisUrl: string; prefix: string }) => Promise<void> | void;
}

export interface ExecuteCaseOptions {
  runId: string;
  caseRecord: CaseRecord;
  kind: "control" | "exercise" | "replay";
  sourceDir: string;
  artifactDir: string;
  services: CaseServices;
  manifest: TargetManifest;
  /** Default "bullmq-checkout@1". */
  adapterVersion?: string;
  /** Default `manifest.limits.caseTimeoutMs`. */
  timeoutMs?: number;
  signal?: AbortSignal;
  registryDir?: string;
  onEvent?: (e: LabEvent) => void;
  faults?: TestFaults;
  keepDatabase?: boolean;
  /** Default "checkout". */
  queueName?: string;
  /** Called with the database name before it is created, so the owner can drop leftovers after a crash. */
  onDatabase?: (name: string) => Promise<void> | void;
}

const DEFAULT_ADAPTER_VERSION = "bullmq-checkout@1";
const POLL_MS = 150;
const READY_TIMEOUT_MS = 20_000;
const HTTP_TIMEOUT_MS = 10_000;
const INFRA_TRIES = 3;
const INFRA_BACKOFF_MS = [300, 600, 1200];
const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");

const noop = (): void => undefined;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function errText(err: unknown): string {
  return redact(err instanceof Error ? err.message : String(err)).slice(0, 600);
}

function shortHash(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 12);
}

function compactUtc(): string {
  return `${new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z")}-${randomBytes(2).toString("hex")}`;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/** Evidence is never deleted: an existing path is renamed out of the way. */
export async function supersede(p: string): Promise<void> {
  if (await pathExists(p)) await rename(p, `${p}.superseded-${compactUtc()}`);
}

function redactDeep(v: unknown): unknown {
  if (typeof v === "string") return redact(v);
  if (Array.isArray(v)) return v.map(redactDeep);
  if (v !== null && typeof v === "object") {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, redactDeep(x)]));
  }
  return v;
}

/** Pretty JSON with every string redacted. */
function pretty(v: unknown): string {
  return `${JSON.stringify(redactDeep(v), null, 2)}\n`;
}

async function tailLog(path: string, lines: number): Promise<string> {
  try {
    const text = await readFile(path, "utf8");
    return redact(text.trimEnd().split("\n").slice(-lines).join("\n"));
  } catch {
    return "(no log)";
  }
}

/** Waits until a file stops growing: process log streams are flushed shortly after the process exits. */
async function settleFile(path: string): Promise<void> {
  let last = -1;
  for (let i = 0; i < 20; i++) {
    let size: number;
    try {
      size = (await stat(path)).size;
    } catch {
      return;
    }
    if (size === last) return;
    last = size;
    await sleep(40);
  }
}

async function redisPing(url: string): Promise<void> {
  const r = new Redis(url, {
    lazyConnect: true,
    connectTimeout: 2000,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
    enableOfflineQueue: false,
  });
  r.on("error", noop);
  try {
    await r.connect();
    const pong = await withTimeout(r.ping(), 3000, "redis ping");
    if (pong !== "PONG") throw new Error(`unexpected redis reply ${pong}`);
  } finally {
    r.disconnect();
  }
}

/** Creates the case database; a retry after a half-finished attempt accepts the database that is already there. */
async function ensureDatabase(adminUrl: string, name: string): Promise<string> {
  try {
    return await createDatabase(adminUrl, name);
  } catch (err) {
    if (!/already exists/i.test(errText(err))) throw err;
    const u = new URL(adminUrl);
    u.pathname = `/${name}`;
    return u.toString();
  }
}

/** Every `*.sql` in lexical order, one transaction each. Returns the file names. */
async function applyMigrations(databaseUrl: string, dir: string): Promise<string[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  if (files.length === 0) throw new Error(`no *.sql migrations found in ${dir}`);
  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5000 });
  client.on("error", noop);
  await client.connect();
  try {
    for (const file of files) {
      const sql = await readFile(join(dir, file), "utf8");
      try {
        await client.query("BEGIN");
        await client.query(sql);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(noop);
        throw new Error(`migration ${file} failed: ${errText(err)}`, { cause: err });
      }
    }
  } finally {
    await client.end().catch(noop);
  }
  return files;
}

/** Version of the bullmq package the target resolves from `sourceDir`. */
function bullmqVersion(sourceDir: string): string {
  try {
    const req = createRequire(join(sourceDir, "package.json"));
    let dir = dirname(req.resolve("bullmq"));
    for (let i = 0; i < 8; i++) {
      const file = join(dir, "package.json");
      if (existsSync(file)) {
        const json = JSON.parse(readFileSync(file, "utf8")) as { name?: string; version?: string };
        if (json.name === "bullmq" && typeof json.version === "string") return json.version;
      }
      dir = dirname(dir);
    }
  } catch {
    // fall through
  }
  return "unknown";
}

function mapSubmissionStatus(raw: unknown, httpStatus: number): SubmissionResult["status"] {
  switch (raw) {
    case "accepted":
    case "enqueued":
      return "accepted";
    case "exists":
    case "conflict":
    case "invalid":
    case "not-found":
      return raw;
    default:
      return httpStatus === 404 ? "not-found" : "error";
  }
}

function emptyReport(inputs: OrderInput[], expectedInvariants: CaseRecord["expectedInvariants"]): InvariantReport {
  const e = emptyEvidence();
  const full = checkInvariants({ inputs, submissions: [], ...e, expectedInvariants });
  return { ...full, results: [], violated: [], proven: [], unanswered: [] };
}

function repoRelative(p: string): string {
  const rel = relative(REPO_ROOT, p);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) ? rel : p;
}

function replayText(o: {
  caseId: string;
  runId: string;
  kind: string;
  attempt: number;
  revision: string;
  sourceDir: string;
  artifactDir: string;
}): string {
  const source = repoRelative(o.sourceDir);
  return [
    `# Clean replay of ${o.caseId} (${o.kind}, attempt ${o.attempt}) on fresh services`,
    `npm run encore -- replay --run ${o.runId} --case ${o.caseId} --revision ${o.revision}`,
    "# Lab-only equivalent (no coordinator needed):",
    `node packages/lab/src/cli.ts replay --case ${repoRelative(join(o.artifactDir, "case.json"))} --source ${source} --kind replay`,
    "",
  ].join("\n");
}

interface ObservedCounts {
  [state: string]: number;
}

function tally(jobs: ObservedJob[]): ObservedCounts {
  const out: ObservedCounts = {};
  for (const j of jobs) out[j.state] = (out[j.state] ?? 0) + 1;
  return out;
}

const TERMINAL = new Set(["completed", "failed"]);

/** The record could not be parsed: still a schema-valid (blocked) observation, never a throw. */
async function invalidRecordObservation(o: ExecuteCaseOptions, err: unknown, t0: number): Promise<Observation> {
  const raw = (o.caseRecord ?? {}) as Partial<Record<string, unknown>>;
  const caseId = typeof raw.caseId === "string" && /^case_[A-Za-z0-9_-]{4,96}$/.test(raw.caseId) ? raw.caseId : "case_invalid_record";
  const sourceSha = typeof raw.sourceSha === "string" && /^[0-9a-f]{40}$/.test(raw.sourceSha) ? raw.sourceSha : "0".repeat(40);
  const attempt = typeof raw.attempt === "number" && Number.isInteger(raw.attempt) && raw.attempt >= 1 ? raw.attempt : 1;
  const observation = Observation.parse(
    redactDeep({
      schemaVersion: "encore/1",
      runId: o.runId,
      at: nowIso(),
      correlationId: caseId,
      caseId,
      attempt,
      kind: o.kind,
      revision: raw.revision === "candidate" ? "candidate" : "baseline",
      sourceSha,
      workerIdentity: "none",
      barrierEvents: [],
      hookReached: null,
      persistedRowIds: { charges: [], orders: [], receipts: [], attempts: [] },
      counts: [],
      invariants: [],
      finalJobStates: [],
      elapsedMs: Math.round(performance.now() - t0),
      artifactHashes: {},
      verdict: "blocked",
      verdictReason: `infrastructure error: invalid case record: ${errText(err)}`.slice(0, 1000),
      serviceVersions: { ...o.services.versions, node: process.version, adapter: o.adapterVersion ?? DEFAULT_ADAPTER_VERSION },
    }),
  );
  return observation;
}

/** The delivery pattern a run uses. Duplicate delivery is an injected fault, so a control delivers each order once. */
export function effectivePattern(
  kind: ExecuteCaseOptions["kind"],
  rec: Pick<CaseRecord, "deliveryPattern">,
): CaseRecord["deliveryPattern"] {
  return kind === "control" ? "single" : rec.deliveryPattern;
}

/**
 * Who caused a hold. "stale": a worker that the lab already stopped; two jobs of one worker can wait at the barrier together.
 * H1 is reported by the provider, so there the current worker is the cause only when it passed H0 for the same order.
 */
export function holdSource(
  h: Pick<BarrierHold, "hook" | "pid" | "ctx">,
  s: {
    providerPid: number | null;
    currentWorkerPid: number;
    /** Workers that the lab stopped and saw exit. */
    stoppedPids: ReadonlySet<number>;
    /** False when the target has no H0: then a hold at H1 cannot be traced to a worker. */
    tracesH0: boolean;
    passedH0: (workerPid: number, orderId: unknown) => boolean;
  },
): "current" | "stale" | "unknown" {
  if (h.hook === "H1") {
    if (s.providerPid !== null && h.pid !== s.providerPid) return "unknown";
    if (s.stoppedPids.has(s.currentWorkerPid)) return "stale";
    return s.stoppedPids.size > 0 && s.tracesH0 && !s.passedH0(s.currentWorkerPid, h.ctx.orderId) ? "stale" : "current";
  }
  if (s.stoppedPids.has(h.pid)) return "stale";
  return h.pid === s.currentWorkerPid ? "current" : "unknown";
}

/** One execution of one case on a fresh dataset. Never throws for case-level problems; always cleans up its processes. */
export async function executeCase(o: ExecuteCaseOptions): Promise<Observation> {
  const t0 = performance.now();
  let rec: CaseRecord;
  try {
    rec = CaseRecord.parse(o.caseRecord);
  } catch (err) {
    return invalidRecordObservation(o, err, t0);
  }

  const kind = o.kind;
  const attempt = rec.attempt;
  const adapterVersion = o.adapterVersion ?? DEFAULT_ADAPTER_VERSION;
  const queueName = o.queueName ?? "checkout";
  const timeoutMs = o.timeoutMs ?? o.manifest.limits.caseTimeoutMs;
  const deadline = Date.now() + timeoutMs;
  const labId = `lab_${shortHash(o.runId, rec.caseId, kind, String(attempt), randomBytes(4).toString("hex"))}`;
  const execName = `${kind}-${attempt}`;
  const execDir = join(o.artifactDir, "exec", execName);
  const logsDir = join(o.artifactDir, "logs");
  const prefix = `enc:${rec.caseId}:${execName}-${labId}`;
  const ledgerPath = join(execDir, "provider-ledger.sqlite");
  const dbName = databaseName([o.runId, rec.caseId, kind, String(attempt), labId]);

  // `control` is the same inputs with no injected fault: no hook and single delivery.
  const hook = kind === "control" ? null : rec.hook;
  const deliveryPattern = effectivePattern(kind, rec);
  const interruptionsPlanned = hook === null ? 0 : rec.interruptions;
  const refs = referenceInputs(rec.inputs);
  const log = createEventLog({ runId: o.runId, caseId: rec.caseId, labId, kind }, o.onEvent);

  let databaseUrl = "";
  let providerUrl = "";
  let apiUrl = "";
  // The casts keep TypeScript from narrowing these to their initial value: closures below assign them.
  let infraError = null as string | null;
  let unexpectedWorkerExit = null as string | null;
  let timedOut = false as boolean;
  let stopping = false as boolean;
  let dbRequested = false as boolean;
  let pendingHolds = 0;
  let holdChain: Promise<void> = Promise.resolve();
  const waitingHolds = new Set<BarrierHold>();
  /** Pids of workers that the lab stopped and saw exit. */
  const stoppedWorkers = new Set<number>();
  let provider = null as ManagedProcess | null;
  let currentWorker = null as ManagedProcess | null;
  let barrier = null as BarrierServer | null;
  let observer = null as QueueObserver | null;
  let evidence = null as Evidence | null;
  let evidenceError = null as string | null;
  let outage = null as string | null;
  let caseStarted = false as boolean;
  const procs: ManagedProcess[] = [];
  const workerPids: number[] = [];
  const labKilled = new Set<ManagedProcess>();
  const roleCounter: Record<string, number> = {};
  const barrierEvents: Observation["barrierEvents"] = [];
  const submissions: SubmissionResult[] = [];
  const enqueued: Array<{ orderId: string; jobId: string }> = [];
  const aborted = (): boolean => o.signal?.aborted === true;

  /** Emits a lab event, then lets a test fault react to it. */
  const ev = async (action: string, detail: LabEventDetail = {}): Promise<void> => {
    const e = log.emit(action, detail);
    if (o.faults?.onEvent) {
      try {
        await o.faults.onEvent(e, { databaseUrl, redisUrl: o.services.redisUrl, prefix });
      } catch {
        // A failing test fault must not take the case runner down.
      }
    }
  };

  const fail = async (message: string): Promise<void> => {
    const text = redact(message).slice(0, 900);
    if (infraError === null) infraError = text;
    await ev("infra.error", { message: text });
  };

  const retrying = async <T>(what: string, fn: () => Promise<T>): Promise<T> => {
    for (let tries = 1; ; tries++) {
      try {
        return await fn();
      } catch (err) {
        if (tries >= INFRA_TRIES || aborted()) throw err;
        await ev("infra.retry", { what, attempt: tries, error: errText(err) });
        await sleep(INFRA_BACKOFF_MS[tries - 1] ?? 1200);
      }
    }
  };

  const launch = (role: Labels["role"], script: string, env: Record<string, string>): ManagedProcess => {
    const n = (roleCounter[role] = (roleCounter[role] ?? 0) + 1);
    const p = spawnManaged({
      name: `${role}-${n}`,
      script,
      cwd: o.sourceDir,
      env,
      labels: { runId: o.runId, caseId: rec.caseId, labId, role },
      logPath: join(logsDir, `${execName}-${role}-${n}.log`),
      readyTimeoutMs: READY_TIMEOUT_MS,
      ...(o.registryDir ? { registryDir: o.registryDir } : {}),
    });
    procs.push(p);
    if (role === "worker") workerPids.push(p.pid);
    return p;
  };

  /** A process the lab did not stop that exits is reported; a worker exit also ends the wait. */
  const watch = (role: Labels["role"], p: ManagedProcess): void => {
    void p.exited.then(async ({ code, signal }) => {
      if (stopping || labKilled.has(p)) return;
      const how = `exit code ${String(code)} / signal ${String(signal)}`;
      if (role === "worker") {
        if (p !== currentWorker) return;
        unexpectedWorkerExit ??= how;
        await ev("worker.exited_unexpectedly", { pid: p.pid, exit: how });
      } else if (caseStarted) {
        // A support process dying mid-case (for example after its database went away) is an outage:
        // the evidence is incomplete, so the case is inconclusive rather than blocked.
        outage ??= `${role} process exited unexpectedly during the case (${how})`;
        await ev("infra.error", { message: outage });
      } else {
        await fail(`${role} process exited unexpectedly (${how})`);
      }
    });
  };

  const awaitReady = async (role: Labels["role"], p: ManagedProcess): Promise<ReadyLine> => {
    try {
      const ready = await p.ready;
      await ev("process.started", { role, pid: p.pid, ...(typeof ready.port === "number" ? { port: ready.port } : {}) });
      watch(role, p);
      return ready;
    } catch (err) {
      await p.exited;
      await sleep(150);
      const tail = await tailLog(p.logPath, 20);
      throw new Error(`${role} did not become ready: ${errText(err)}\n--- last 20 log lines ---\n${tail}`, { cause: err });
    }
  };

  const targetEnv = (): Record<string, string> => ({
    DATABASE_URL: databaseUrl,
    REDIS_URL: o.services.redisUrl,
    QUEUE_PREFIX: prefix,
    QUEUE_NAME: queueName,
    PROVIDER_URL: providerUrl,
    RECEIPT_URL: providerUrl,
    ENCORE_BARRIER_URL: barrier?.url ?? "",
  });

  const launchWorker = (): ManagedProcess =>
    launch("worker", join(o.sourceDir, o.manifest.entry.worker), {
      ...targetEnv(),
      WORKER_CONCURRENCY: deliveryPattern === "duplicate-concurrent" ? "2" : "1",
    });

  const sourceOf = (h: BarrierHold, worker: ManagedProcess): ReturnType<typeof holdSource> =>
    holdSource(h, {
      providerPid: provider?.pid ?? null,
      currentWorkerPid: worker.pid,
      stoppedPids: stoppedWorkers,
      tracesH0: o.manifest.hooks.includes("H0"),
      passedH0: (pid, orderId) => (barrier?.passes() ?? []).some((p) => p.hook === "H0" && p.pid === pid && p.ctx.orderId === orderId),
    });

  /** Not an interruption: arm the barrier again before the replacement worker can reach it. */
  const discardStale = async (h: BarrierHold): Promise<void> => {
    waitingHolds.delete(h);
    h.discard();
    await ev("barrier.stale", { hook: h.hook, pid: h.pid, orderId: typeof h.ctx.orderId === "string" ? h.ctx.orderId : null });
  };

  /** One interruption: verify the worker, kill it, release the barrier, start a replacement. */
  const handleHold = async (h: BarrierHold): Promise<void> => {
    try {
      // Discarded while it waited behind the hold that stopped its worker.
      if (!waitingHolds.delete(h)) return;
      await ev("barrier.reached", { hook: h.hook, pid: h.pid, orderId: typeof h.ctx.orderId === "string" ? h.ctx.orderId : null });
      const worker = currentWorker;
      if (stopping || aborted() || infraError !== null || unexpectedWorkerExit !== null || worker === null) {
        h.release();
        return;
      }
      const id = await verifyIdentity(worker);
      await ev("worker.identity_verified", { pid: worker.pid, ok: id.ok, detail: id.detail });
      if (!id.ok) {
        h.release();
        await fail(`worker identity check failed: ${id.detail}`);
        return;
      }
      const source = sourceOf(h, worker);
      if (source === "stale") {
        await discardStale(h);
        return;
      }
      if (source === "unknown") {
        h.release();
        const expected = h.hook === "H1" ? `the provider pid ${String(provider?.pid)}` : `the current worker pid ${worker.pid}`;
        await fail(`barrier ${h.hook} was reached by pid ${h.pid}, not by ${expected}`);
        return;
      }

      labKilled.add(worker);
      const killed = await killVerified(worker);
      barrierEvents.push({ hook: h.hook, at: h.at, workerPid: worker.pid, exitObserved: killed.exitObserved });
      await ev("worker.killed", { pid: worker.pid, exitObserved: killed.exitObserved, detail: killed.detail });
      h.release();
      await ev("barrier.released", { hook: h.hook });
      if (!killed.exitObserved) {
        await fail(`worker pid ${worker.pid} was not confirmed gone: ${killed.detail}`);
        return;
      }
      stoppedWorkers.add(worker.pid);
      for (const waiting of [...waitingHolds]) if (sourceOf(waiting, worker) === "stale") await discardStale(waiting);
      if (stopping || aborted()) return;

      const next = launchWorker();
      currentWorker = next;
      await awaitReady("worker", next);
      await ev("worker.restarted", { pid: next.pid, previousPid: worker.pid });
    } catch (err) {
      h.release();
      await fail(`interruption handling failed: ${errText(err)}`);
    } finally {
      pendingHolds -= 1;
    }
  };

  const onHold = (h: BarrierHold): void => {
    // A request of a stopped worker can arrive after its replacement was launched.
    if (currentWorker !== null && sourceOf(h, currentWorker) === "stale") {
      void discardStale(h);
      return;
    }
    pendingHolds += 1;
    waitingHolds.add(h);
    holdChain = holdChain.then(() => handleHold(h));
  };

  const postJson = async (path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> => {
    const res = await fetch(`${apiUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      const v: unknown = JSON.parse(text);
      if (v !== null && typeof v === "object" && !Array.isArray(v)) json = v as Record<string, unknown>;
    } catch {
      // non-JSON body: status alone decides
    }
    return { status: res.status, json };
  };

  const recordEnqueued = (orderId: string, json: Record<string, unknown>): void => {
    if (typeof json.jobId === "string") enqueued.push({ orderId, jobId: json.jobId });
  };

  const submitOrder = async (input: OrderInput): Promise<SubmissionResult["status"]> => {
    let status: SubmissionResult["status"] = "error";
    let httpStatus: number | null = null;
    try {
      const r = await postJson("/orders", input);
      httpStatus = r.status;
      status = mapSubmissionStatus(r.json.status, r.status);
      if (status === "accepted") recordEnqueued(input.orderId, r.json);
    } catch (err) {
      await ev("infra.retry", { what: "order submission", error: errText(err) });
    }
    submissions.push({ input, kind: "order", status, httpStatus });
    await ev("order.submitted", { orderId: input.orderId, status, httpStatus });
    return status;
  };

  const submitDelivery = async (input: OrderInput): Promise<void> => {
    let status: SubmissionResult["status"] = "error";
    let httpStatus: number | null = null;
    try {
      const r = await postJson(`/orders/${encodeURIComponent(input.orderId)}/deliveries`, {});
      httpStatus = r.status;
      status = mapSubmissionStatus(r.json.status, r.status);
      if (status === "accepted") recordEnqueued(input.orderId, r.json);
    } catch (err) {
      await ev("infra.retry", { what: "delivery submission", error: errText(err) });
    }
    submissions.push({ input, kind: "delivery", status, httpStatus });
    await ev("delivery.enqueued", { orderId: input.orderId, status, httpStatus });
  };

  let report: InvariantReport = emptyReport(rec.inputs, rec.expectedInvariants);

  try {
    await mkdir(o.artifactDir, { recursive: true });
    await supersede(execDir);
    await mkdir(execDir, { recursive: true });
    await mkdir(logsDir, { recursive: true });
    await ev("case.started", {
      kind,
      attempt,
      hook,
      interruptions: interruptionsPlanned,
      deliveryPattern,
      casePattern: rec.deliveryPattern,
      seed: rec.seed,
      orders: refs.length,
      revision: rec.revision,
    });

    // 1. Fresh dataset with bounded retry (T10).
    try {
      await retrying("redis ping", () => redisPing(o.services.redisUrl));
      dbRequested = true;
      await o.onDatabase?.(dbName);
      databaseUrl = await retrying("database create", () => ensureDatabase(o.services.pgAdminUrl, dbName));
      await ev("services.checked", { redis: "ok", postgres: "ok" });
      await ev("db.created", { database: dbName });
    } catch (err) {
      await fail(`services unavailable: ${errText(err)}`);
    }

    if (infraError === null) {
      try {
        const files = await applyMigrations(databaseUrl, join(o.sourceDir, o.manifest.entry.migrations));
        await ev("migrations.applied", { files: files.join(",") });
      } catch (err) {
        await fail(errText(err));
      }
    }

    // 2. Barrier and processes.
    if (infraError === null) {
      barrier = await startBarrierServer(
        { labId, hook, interruptions: interruptionsPlanned, targetOrderId: refs[0]?.orderId ?? null },
        {
          onHold,
          onPass: (p) => {
            log.emit("hook.passed", {
              hook: p.hook,
              pid: p.pid,
              held: p.held,
              orderId: typeof p.ctx.orderId === "string" ? p.ctx.orderId : null,
            });
          },
        },
      );
      try {
        provider = launch("provider", join(o.sourceDir, "provider", "server.ts"), {
          PROVIDER_PORT: "0",
          PROVIDER_LEDGER: ledgerPath,
          PROVIDER_DELAY_MS: String(rec.providerDelayMs),
          ENCORE_BARRIER_URL: barrier.url,
        });
        const pr = await awaitReady("provider", provider);
        providerUrl = `http://127.0.0.1:${String(pr.port)}`;
        const api = launch("api", join(o.sourceDir, o.manifest.entry.api), { ...targetEnv(), API_PORT: "0" });
        currentWorker = launchWorker();
        const [ar] = await Promise.all([awaitReady("api", api), awaitReady("worker", currentWorker)]);
        apiUrl = `http://127.0.0.1:${String(ar.port)}`;
        caseStarted = true;
      } catch (err) {
        await fail(errText(err));
      }
    }

    // 3. Submit inputs according to the delivery pattern.
    const sequentialPending = new Map<string, OrderInput>();
    if (infraError === null) {
      observer = openQueueObserver({ redisUrl: o.services.redisUrl, prefix, queueName });
      for (const input of rec.inputs) {
        if (aborted()) break;
        const status = await submitOrder(input);
        const isReference = refs.includes(input);
        if (status === "accepted" && isReference) {
          if (deliveryPattern === "duplicate-concurrent") await submitDelivery(input);
          else if (deliveryPattern === "duplicate-sequential") sequentialPending.set(input.orderId, input);
        }
      }
    }

    // 4. Wait for the queue to settle; interruptions are handled by the barrier callbacks meanwhile.
    if (infraError === null) {
      let pollErrors = 0;
      let jobStates: ObservedJob[];
      for (;;) {
        if (aborted()) {
          await fail("aborted");
          break;
        }
        if (infraError !== null || unexpectedWorkerExit !== null || outage !== null) break;
        if (Date.now() >= deadline) {
          timedOut = true;
          await ev("queue.timeout", { timeoutMs });
          break;
        }
        try {
          jobStates = await observer!.states(enqueued);
          pollErrors = 0;
        } catch (err) {
          pollErrors += 1;
          await ev("infra.retry", { what: "queue poll", attempt: pollErrors, error: errText(err) });
          if (pollErrors >= 20) {
            // Mid-case outage: the evidence is incomplete, so the case is inconclusive (never pass, never a diagnosis).
            outage = `queue unavailable during the case: ${errText(err)}`;
            await ev("infra.error", { message: outage });
            break;
          }
          await sleep(POLL_MS * 2);
          continue;
        }
        for (const [orderId, input] of [...sequentialPending]) {
          const first = jobStates.find((j) => j.orderId === orderId);
          if (first && TERMINAL.has(first.state)) {
            sequentialPending.delete(orderId);
            await submitDelivery(input);
          }
        }
        const allTerminal = enqueued.length > 0 && jobStates.length === new Set(enqueued.map((e) => e.jobId)).size;
        const settled = allTerminal && jobStates.every((j) => TERMINAL.has(j.state));
        if (settled && pendingHolds === 0 && sequentialPending.size === 0) {
          await ev("queue.settled", tally(jobStates));
          break;
        }
        if (enqueued.length === 0 && sequentialPending.size === 0) {
          await ev("queue.settled", { jobs: 0 });
          break;
        }
        await sleep(POLL_MS);
      }
    }
    await holdChain.catch(noop);

    // 5. Independent evidence (never from the worker).
    stopping = true;
    for (const p of procs) await stopManaged(p).catch(noop);
    if (databaseUrl !== "" && existsSync(ledgerPath)) {
      try {
        evidence = await retrying("evidence collection", () =>
          collectEvidence({
            databaseUrl,
            ledgerPath,
            redisUrl: o.services.redisUrl,
            prefix,
            queueName,
            extraJobs: enqueued,
            timedOut,
          }),
        );
        await ev("evidence.collected", {
          charges: evidence.charges.length,
          orders: evidence.orders.length,
          receipts: evidence.receipts.length,
          attempts: evidence.attempts.length,
          jobs: evidence.jobs.length,
        });
      } catch (err) {
        evidenceError = `evidence unavailable: ${errText(err)}`;
        await ev("infra.error", { message: evidenceError });
      }
    }
  } catch (err) {
    await fail(`case runner error: ${errText(err)}`);
  } finally {
    stopping = true;
    await holdChain.catch(noop);
    for (const p of procs) await stopManaged(p).catch(noop);
    await barrier?.close().catch(noop);
    if (observer !== null) {
      if (evidence !== null) await observer.obliterate().catch(noop);
      await observer.close().catch(noop);
    }
    if (dbRequested && !o.keepDatabase && evidence !== null) await dropDatabase(o.services.pgAdminUrl, dbName).catch(noop);
  }

  // 6. Verdict.
  const ev2 = evidence ?? emptyEvidence();
  if (evidence !== null) {
    report = checkInvariants({
      inputs: rec.inputs,
      submissions,
      storedInputs: ev2.storedInputs,
      charges: ev2.charges,
      orders: ev2.orders,
      receipts: ev2.receipts,
      attempts: ev2.attempts,
      jobs: ev2.jobs,
      expectedInvariants: rec.expectedInvariants,
    });
  }
  const interruptionsDone = barrierEvents.length;
  let decided = decideVerdict({
    report,
    infraError,
    timedOut,
    timeoutMs,
    hook,
    interruptionsPlanned,
    interruptionsDone,
    unexpectedWorkerExit,
    control: kind === "control",
  });
  if (outage !== null && decided.verdict !== "blocked") {
    decided = { verdict: "inconclusive", reason: outage };
  } else if (evidence === null && decided.verdict !== "blocked") {
    decided = { verdict: "inconclusive", reason: evidenceError ?? "evidence unavailable" };
  }
  if (barrierEvents.some((b) => !b.exitObserved) && decided.verdict !== "blocked") {
    decided = { verdict: "inconclusive", reason: "a worker kill was not confirmed by an observed exit" };
  }
  log.emit("verdict", { verdict: decided.verdict, reason: decided.reason });
  log.emit("case.finished", { elapsedMs: Math.round(performance.now() - t0) });

  // 7. Artifacts.
  const written: string[] = [];
  const put = async (path: string, text: string): Promise<void> => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
    written.push(path);
  };
  const dataset = {
    seed: rec.seed,
    hook,
    interruptions: interruptionsPlanned,
    deliveryPattern,
    casePattern: rec.deliveryPattern,
    providerDelayMs: rec.providerDelayMs,
    inputs: rec.inputs,
    conflictingInputs: conflictingInputs(rec.inputs),
    adapterVersion,
    sourceSha: rec.sourceSha,
    sourceDir: o.sourceDir,
    serviceVersions: o.services.versions,
    expected: expectedCounts(rec.inputs),
    expectedInvariants: rec.expectedInvariants,
  };
  const serviceVersions: Record<string, string> = {
    ...o.services.versions,
    node: process.version,
    bullmq: bullmqVersion(o.sourceDir),
    adapter: adapterVersion,
    provider: "mock-provider@1",
  };
  const hashes: Record<string, string> = {};
  try {
    await mkdir(execDir, { recursive: true });
    await put(join(o.artifactDir, "case.json"), pretty(rec));
    await put(join(execDir, "rows.json"), pretty({ ...ev2, submissions }));
    await put(
      join(execDir, "events.jsonl"),
      log
        .events()
        .map((e) => JSON.stringify(redactDeep(e)))
        .join("\n") + "\n",
    );
    await put(join(execDir, "dataset.json"), pretty(dataset));
    await put(join(o.artifactDir, "rows.json"), pretty({ ...ev2, submissions }));
    await put(
      join(o.artifactDir, "replay.txt"),
      replayText({
        caseId: rec.caseId,
        runId: o.runId,
        kind,
        attempt,
        revision: rec.revision,
        sourceDir: o.sourceDir,
        artifactDir: o.artifactDir,
      }),
    );
    const extra: string[] = [];
    if (existsSync(ledgerPath)) extra.push(ledgerPath);
    for (const f of await readdir(logsDir).catch(() => [] as string[])) if (f.startsWith(`${execName}-`)) extra.push(join(logsDir, f));
    for (const f of [...written, ...extra]) {
      if (f.endsWith(".log")) await settleFile(f);
      hashes[relative(o.artifactDir, f)] = sha256(await readFile(f));
    }
  } catch (err) {
    log.emit("infra.error", { message: `artifact write failed: ${errText(err)}` });
  }

  const observation = Observation.parse({
    schemaVersion: "encore/1",
    runId: o.runId,
    at: nowIso(),
    correlationId: rec.caseId,
    caseId: rec.caseId,
    attempt,
    kind,
    revision: rec.revision,
    sourceSha: rec.sourceSha,
    workerIdentity: `${labId} pids=${workerPids.join(",")}`.slice(0, 200),
    barrierEvents,
    hookReached: hook === null ? null : interruptionsDone > 0,
    persistedRowIds: {
      charges: ev2.charges.map((r) => r.id),
      orders: ev2.orders.map((r) => r.id),
      receipts: ev2.receipts.map((r) => r.id),
      attempts: ev2.attempts.map((r) => r.id),
    },
    counts: report.counts,
    invariants: report.results,
    finalJobStates: ev2.jobs,
    elapsedMs: Math.round(performance.now() - t0),
    artifactHashes: hashes,
    verdict: decided.verdict,
    verdictReason: redact(decided.reason).slice(0, 1000),
    serviceVersions,
  });
  try {
    await writeFile(join(o.artifactDir, `observation-${kind}-${attempt}.json`), pretty(observation));
  } catch {
    // the caller still gets the observation
  }
  return observation;
}
