import type { EventRecord } from "@encore/contracts";

/**
 * Merge incoming events into an existing list. Pure: returns a new array.
 * De-duplicates by seq (the first copy wins), keeps ascending seq order and ignores
 * events that belong to a different run than the list (or, for an empty list, than the first incoming event).
 */
export function mergeEvents(existing: readonly EventRecord[], incoming: readonly EventRecord[]): EventRecord[] {
  const runId = existing[0]?.runId ?? incoming[0]?.runId;
  const bySeq = new Map<number, EventRecord>();
  for (const e of existing) {
    if (e.runId === runId && Number.isInteger(e.seq) && e.seq >= 1 && !bySeq.has(e.seq)) bySeq.set(e.seq, e);
  }
  for (const e of incoming) {
    if (e.runId === runId && Number.isInteger(e.seq) && e.seq >= 1 && !bySeq.has(e.seq)) bySeq.set(e.seq, e);
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/** Missing sequence numbers between 1 and the highest seq present. */
export function findGaps(events: readonly EventRecord[]): number[] {
  const seen = new Set<number>();
  let max = 0;
  for (const e of events) {
    seen.add(e.seq);
    if (e.seq > max) max = e.seq;
  }
  const gaps: number[] = [];
  for (let s = 1; s <= max; s++) if (!seen.has(s)) gaps.push(s);
  return gaps;
}

/** Highest seq N such that 1..N are all present (0 when seq 1 is missing). */
export function lastContiguousSeq(events: readonly EventRecord[]): number {
  const seen = new Set<number>();
  for (const e of events) seen.add(e.seq);
  let n = 0;
  while (seen.has(n + 1)) n++;
  return n;
}
