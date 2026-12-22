import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { nowIso } from "@encore/contracts";
import { ReadOnlyStoreError, StaleWriterError } from "./errors.ts";

const SCHEMA_V1 = `
CREATE TABLE run(id INTEGER PRIMARY KEY CHECK(id=1), run_id TEXT NOT NULL, json TEXT NOT NULL);
CREATE TABLE cases(case_id TEXT PRIMARY KEY, ordinal INTEGER UNIQUE NOT NULL, phase TEXT NOT NULL, json TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE observations(id INTEGER PRIMARY KEY AUTOINCREMENT, case_id TEXT NOT NULL, kind TEXT NOT NULL, attempt INTEGER NOT NULL, revision TEXT NOT NULL, op_key TEXT UNIQUE NOT NULL, json TEXT NOT NULL);
CREATE TABLE findings(finding_id TEXT PRIMARY KEY, fingerprint TEXT UNIQUE NOT NULL, json TEXT NOT NULL);
CREATE TABLE candidates(candidate_id TEXT PRIMARY KEY, finding_id TEXT NOT NULL, attempt INTEGER NOT NULL, json TEXT NOT NULL);
CREATE TABLE events(seq INTEGER PRIMARY KEY, json TEXT NOT NULL);
CREATE TABLE journal(op_key TEXT PRIMARY KEY, phase TEXT NOT NULL, operation TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('begun','ref','completed','paused')), intent TEXT, external_ref TEXT, result TEXT, digest TEXT, begin_count INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, pause_reason TEXT);
CREATE TABLE lease(id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT NOT NULL, pid INTEGER NOT NULL, host TEXT NOT NULL, generation INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE checkpoints(generation INTEGER PRIMARY KEY, workflow_key TEXT NOT NULL, workflow_fingerprint TEXT NOT NULL, version INTEGER NOT NULL, step TEXT NOT NULL, digest TEXT NOT NULL, at TEXT NOT NULL, json TEXT NOT NULL);
CREATE INDEX checkpoints_key ON checkpoints(workflow_key, generation);
CREATE TABLE workflows(workflow_key TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('running','succeeded','failed','paused')), input TEXT, output TEXT, omega_run_id TEXT, started_at TEXT NOT NULL, updated_at TEXT NOT NULL, attempts INTEGER NOT NULL);
CREATE TABLE counters(name TEXT PRIMARY KEY, value INTEGER NOT NULL);
CREATE TABLE capabilities(name TEXT PRIMARY KEY, json TEXT NOT NULL);
`;

const LATEST_VERSION = 1;

/** Shared connection state for every sub-store. */
export class StoreCtx {
  readonly db: DatabaseSync;
  readonly runDir: string;
  readonly clock: () => number;
  readonly readOnly: boolean;
  /** Lease generation held by this store, or null. */
  generation: number | null = null;
  leaseOwner: string | null = null;
  leaseTtlMs = 15000;
  /** Called after this store takes over the lease. */
  onAcquire: (() => void) | null = null;
  private depth = 0;

  constructor(db: DatabaseSync, runDir: string, clock: () => number, readOnly: boolean) {
    this.db = db;
    this.runDir = runDir;
    this.clock = clock;
    this.readOnly = readOnly;
  }

  now(): string {
    return nowIso(this.clock);
  }

  get inTx(): boolean {
    return this.depth > 0;
  }

  assertWritable(): void {
    if (this.readOnly) throw new ReadOnlyStoreError();
  }

  get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }

  all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  run(sql: string, ...params: SQLInputValue[]): void {
    this.db.prepare(sql).run(...params);
  }

  /** Throws StaleWriterError unless the lease row still carries our generation. */
  checkLease(): void {
    const row = this.get<{ generation: number }>("SELECT generation FROM lease WHERE id=1");
    const actual = row?.generation ?? null;
    if (this.generation === null || actual !== this.generation) throw new StaleWriterError(this.generation, actual);
  }

  /**
   * One BEGIN IMMEDIATE transaction. With `checkLease` (the default for every mutation) the first
   * statement verifies our lease generation, so a stale writer writes nothing. Re-entrant.
   */
  tx<T>(fn: () => T, opts: { checkLease?: boolean } = {}): T {
    this.assertWritable();
    if (this.depth > 0) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.depth++;
    try {
      if (opts.checkLease !== false) this.checkLease();
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // connection already rolled back
      }
      throw err;
    } finally {
      this.depth--;
    }
  }

  /** Deferred read transaction: a consistent snapshot across several reads. */
  readTx<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.db.exec("BEGIN");
    this.depth++;
    try {
      return fn();
    } finally {
      this.depth--;
      try {
        this.db.exec("COMMIT");
      } catch {
        // nothing to commit
      }
    }
  }
}

export function openDb(path: string, readOnly: boolean): DatabaseSync {
  const db = new DatabaseSync(path, { readOnly });
  db.exec("PRAGMA busy_timeout=5000");
  if (!readOnly) {
    db.exec("PRAGMA journal_mode=WAL");
    db.exec("PRAGMA synchronous=FULL");
  }
  db.exec("PRAGMA foreign_keys=ON");
  return db;
}

export function migrate(ctx: StoreCtx): void {
  if (ctx.readOnly) {
    const row = ctx.get<{ v: number | null }>("SELECT MAX(version) AS v FROM schema_migrations");
    if (!row || (row.v ?? 0) < 1) throw new Error("run store has no schema");
    return;
  }
  ctx.tx(
    () => {
      ctx.db.exec("CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT)");
      const row = ctx.get<{ v: number | null }>("SELECT MAX(version) AS v FROM schema_migrations");
      const current = row?.v ?? 0;
      if (current > LATEST_VERSION) throw new Error(`run store schema version ${current} is newer than supported ${LATEST_VERSION}`);
      if (current < 1) {
        ctx.db.exec(SCHEMA_V1);
        ctx.run("INSERT INTO schema_migrations(version, applied_at) VALUES(1, ?)", ctx.now());
      }
    },
    { checkLease: false },
  );
}
