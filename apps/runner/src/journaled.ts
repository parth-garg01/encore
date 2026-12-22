import { operationKey } from "@encore/contracts";
import type { Actor } from "@encore/contracts";
import type { EventInput, JournalEntry, RunStore } from "@encore/state";
import { PausedOperationError } from "./errors.ts";

export { PausedOperationError };

export type Reconciled<T> =
  { kind: "completed"; result: T } | { kind: "retry"; reason: string } | { kind: "unreconcilable"; reason: string };

export interface JournalContext {
  store: RunStore;
  /** Appends an event (the coordinator adds `fixture` and the default correlation ID). */
  emit: (event: Omit<EventInput, "correlationId"> & { correlationId?: string }) => unknown;
}

export interface OpSpec {
  scenario: string;
  phase: string;
  operation: string;
  attempt: number;
  intent?: unknown;
  caseId?: string | null;
  findingId?: string | null;
  candidateId?: string | null;
  actor?: Actor;
}

/** The journal key for an operation of this run (PRD 7 point 3). */
export function journalKey(store: RunStore, spec: Pick<OpSpec, "scenario" | "phase" | "operation" | "attempt">): string {
  const run = store.runs.get();
  if (!run) throw new Error("journaled operations need a run record");
  return operationKey({
    runId: run.runId,
    scenario: spec.scenario,
    sourceSha: run.baseSha,
    phase: spec.phase,
    operation: spec.operation,
    attempt: spec.attempt,
  });
}

/**
 * Execute an external effect at most once per key. A completed entry returns its stored result; an in-flight entry left by a
 * previous process is reconciled against the outside world (completed, retry under the same key, or unreconcilable -> paused).
 */
export async function runJournaled<T>(
  ctx: JournalContext,
  spec: OpSpec,
  exec: (recordRef: (ref: string) => void, key: string) => Promise<T>,
  reconcile: (entry: JournalEntry) => Promise<Reconciled<T>>,
): Promise<T> {
  const { store } = ctx;
  const key = journalKey(store, spec);
  const ids = { caseId: spec.caseId ?? null, findingId: spec.findingId ?? null, candidateId: spec.candidateId ?? null };
  const base = { actor: spec.actor ?? ("controller" as Actor), ...ids, correlationId: spec.scenario };
  const detail = { key, phase: spec.phase, operation: spec.operation, attempt: spec.attempt };
  const reused = (entry: JournalEntry, how: string): T => {
    store.counters.incr("reusedOperations");
    ctx.emit({ ...base, action: "op.reused", status: "reused", detail: { ...detail, how } });
    return entry.result as T;
  };

  const existing = store.journal.get(key);
  if (existing?.status === "completed") return reused(existing, "completed");
  if (existing?.status === "paused") throw new PausedOperationError(key, existing.pauseReason ?? "paused");

  if (existing) {
    const verdict = await reconcile(existing);
    if (verdict.kind === "completed") return reused(store.journal.complete(key, verdict.result), "reconciled");
    if (verdict.kind === "unreconcilable") {
      store.journal.pause(key, verdict.reason);
      ctx.emit({ ...base, action: "op.paused", status: "blocked", detail: { ...detail, reason: verdict.reason } });
      throw new PausedOperationError(key, verdict.reason);
    }
    ctx.emit({ ...base, action: "op.retried", status: "info", detail: { ...detail, reason: verdict.reason } });
    store.journal.begin(key, { phase: spec.phase, operation: spec.operation, intent: spec.intent });
  } else {
    store.journal.begin(key, { phase: spec.phase, operation: spec.operation, intent: spec.intent });
  }

  const result = await exec((ref) => void store.journal.recordRef(key, ref), key);
  return store.journal.complete(key, result).result as T;
}
