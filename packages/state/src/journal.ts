import { canonicalJson, redact, sha256 } from "@encore/contracts";
import type { StoreCtx } from "./db.ts";
import { JournalConflictError } from "./errors.ts";

export type JournalStatus = "begun" | "ref" | "completed" | "paused";

export interface JournalEntry {
  key: string;
  phase: string;
  operation: string;
  status: JournalStatus;
  intent: unknown;
  externalRef: string | null;
  result: unknown;
  digest: string | null;
  beginCount: number;
  createdAt: string;
  updatedAt: string;
  pauseReason: string | null;
}

interface JournalRow {
  op_key: string;
  phase: string;
  operation: string;
  status: JournalStatus;
  intent: string | null;
  external_ref: string | null;
  result: string | null;
  digest: string | null;
  begin_count: number;
  created_at: string;
  updated_at: string;
  pause_reason: string | null;
}

const COLUMNS = "op_key, phase, operation, status, intent, external_ref, result, digest, begin_count, created_at, updated_at, pause_reason";

function toEntry(r: JournalRow): JournalEntry {
  return {
    key: r.op_key,
    phase: r.phase,
    operation: r.operation,
    status: r.status,
    intent: r.intent === null ? null : JSON.parse(r.intent),
    externalRef: r.external_ref,
    result: r.result === null ? null : JSON.parse(r.result),
    digest: r.digest,
    beginCount: r.begin_count,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    pauseReason: r.pause_reason,
  };
}

function json(value: unknown): string {
  return canonicalJson(value === undefined ? null : value);
}

/** Effect journal: records intent before an external effect and the outcome after it. */
export function createJournal(ctx: StoreCtx) {
  const row = (key: string): JournalRow | undefined => ctx.get<JournalRow>(`SELECT ${COLUMNS} FROM journal WHERE op_key=?`, key);
  const need = (key: string): JournalRow => {
    const r = row(key);
    if (!r) throw new Error(`journal key ${key} was never begun`);
    return r;
  };
  return {
    /** Insert as `begun`; an existing key gets begin_count + 1 and is otherwise returned unchanged. */
    begin(key: string, info: { phase: string; operation: string; intent?: unknown }): JournalEntry {
      return ctx.tx(() => {
        const existing = row(key);
        if (existing) {
          ctx.run("UPDATE journal SET begin_count=begin_count+1 WHERE op_key=?", key);
        } else {
          const at = ctx.now();
          ctx.run(
            `INSERT INTO journal(op_key, phase, operation, status, intent, begin_count, created_at, updated_at)
             VALUES(?, ?, ?, 'begun', ?, 1, ?, ?)`,
            key,
            info.phase,
            info.operation,
            json(info.intent),
            at,
            at,
          );
        }
        return toEntry(need(key));
      });
    },

    /** Record the external reference (for example a provider charge ID). Only from begun/ref. */
    recordRef(key: string, ref: string): JournalEntry {
      return ctx.tx(() => {
        const r = need(key);
        if (r.status !== "begun" && r.status !== "ref") throw new JournalConflictError(key, `cannot record a reference while ${r.status}`);
        ctx.run("UPDATE journal SET status='ref', external_ref=?, updated_at=? WHERE op_key=?", ref, ctx.now(), key);
        return toEntry(need(key));
      });
    },

    /** Same result twice is a no-op; a different result throws JournalConflictError. */
    complete(key: string, result: unknown): JournalEntry {
      return ctx.tx(() => {
        const r = need(key);
        const text = json(result);
        const digest = sha256(text);
        if (r.status === "completed") {
          if (r.digest === digest) return toEntry(r);
          throw new JournalConflictError(key, `already completed with digest ${r.digest}, got ${digest}`);
        }
        ctx.run("UPDATE journal SET status='completed', result=?, digest=?, updated_at=? WHERE op_key=?", text, digest, ctx.now(), key);
        return toEntry(need(key));
      });
    },

    pause(key: string, reason: string): JournalEntry {
      return ctx.tx(() => {
        const r = need(key);
        if (r.status === "completed") throw new JournalConflictError(key, "cannot pause a completed operation");
        ctx.run(
          "UPDATE journal SET status='paused', pause_reason=?, updated_at=? WHERE op_key=?",
          redact(reason).slice(0, 500),
          ctx.now(),
          key,
        );
        return toEntry(need(key));
      });
    },

    get(key: string): JournalEntry | null {
      const r = row(key);
      return r ? toEntry(r) : null;
    },

    list(): JournalEntry[] {
      return ctx.all<JournalRow>(`SELECT ${COLUMNS} FROM journal ORDER BY created_at, rowid`).map(toEntry);
    },
  };
}

export type JournalApi = ReturnType<typeof createJournal>;
