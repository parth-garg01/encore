/** Another live owner holds the run lease. */
export class LeaseHeldError extends Error {
  override name = "LeaseHeldError";
  owner: string;
  pid: number;
  expiresAt: number;
  constructor(owner: string, pid: number, expiresAt: number) {
    super(`run lease is held by ${owner} (pid ${pid}) until ${new Date(expiresAt).toISOString()}`);
    this.owner = owner;
    this.pid = pid;
    this.expiresAt = expiresAt;
  }
}

/** This store no longer owns the lease (or never acquired it); nothing was written. */
export class StaleWriterError extends Error {
  override name = "StaleWriterError";
  expectedGeneration: number | null;
  actualGeneration: number | null;
  constructor(expected: number | null, actual: number | null) {
    super(`stale writer: store holds lease generation ${expected ?? "none"}, lease is at ${actual ?? "none"}; write rejected`);
    this.expectedGeneration = expected;
    this.actualGeneration = actual;
  }
}

/** A journaled operation was completed again with a different result. */
export class JournalConflictError extends Error {
  override name = "JournalConflictError";
  key: string;
  constructor(key: string, message: string) {
    super(`journal conflict for ${key}: ${message}`);
    this.key = key;
  }
}

/** The stored checkpoint belongs to a different workflow definition; never resume it silently. */
export class CheckpointMismatchError extends Error {
  override name = "CheckpointMismatchError";
  workflowKey: string;
  expected: string;
  actual: string;
  constructor(workflowKey: string, expected: string, actual: string) {
    super(`checkpoint for ${workflowKey} was written by workflow ${actual}, expected ${expected}`);
    this.workflowKey = workflowKey;
    this.expected = expected;
    this.actual = actual;
  }
}

/** Checkpoint rows exist but none passes its digest check. */
export class CheckpointCorruptError extends Error {
  override name = "CheckpointCorruptError";
  workflowKey: string;
  constructor(workflowKey: string, detail: string) {
    super(`no valid checkpoint for ${workflowKey}: ${detail}`);
    this.workflowKey = workflowKey;
  }
}

/** A mutation was attempted on a store opened with `readOnly: true`. */
export class ReadOnlyStoreError extends Error {
  override name = "ReadOnlyStoreError";
  constructor() {
    super("run store is read-only");
  }
}
