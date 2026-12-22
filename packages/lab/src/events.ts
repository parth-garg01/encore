import { nowIso, redact } from "@encore/contracts";

export type LabEventDetail = Record<string, string | number | boolean | null>;

export interface LabEvent {
  /** Starts at 1 and grows by 1 within one case execution. */
  seq: number;
  at: string;
  /** Milliseconds since the log was created, from a monotonic clock. */
  elapsedMs: number;
  runId: string;
  caseId: string;
  labId: string;
  /** Execution kind: control, exercise or replay. */
  kind: string;
  action: string;
  detail: LabEventDetail;
}

export interface EventLogBase {
  runId: string;
  caseId: string;
  labId: string;
  kind: string;
}

export interface EventLog {
  emit(action: string, detail?: LabEventDetail): LabEvent;
  events(): LabEvent[];
}

/** Ordered, append-only event log of one case execution. Strings in `detail` pass through `redact`. */
export function createEventLog(base: EventLogBase, sink?: (e: LabEvent) => void): EventLog {
  const origin = performance.now();
  const list: LabEvent[] = [];
  let seq = 0;
  return {
    emit(action, detail = {}) {
      const clean: LabEventDetail = {};
      for (const [k, v] of Object.entries(detail)) clean[k] = typeof v === "string" ? redact(v) : v;
      const event: LabEvent = {
        seq: ++seq,
        at: nowIso(),
        elapsedMs: Math.round(performance.now() - origin),
        runId: base.runId,
        caseId: base.caseId,
        labId: base.labId,
        kind: base.kind,
        action,
        detail: clean,
      };
      list.push(event);
      try {
        sink?.(event);
      } catch {
        // A broken observer must not break the case.
      }
      return event;
    },
    events() {
      return list.map((e) => ({ ...e, detail: { ...e.detail } }));
    },
  };
}
