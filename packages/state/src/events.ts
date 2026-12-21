import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EventRecord, parseRecord, SCHEMA_VERSION, sanitizeDetail } from "@encore/contracts";
import type { StoreCtx } from "./db.ts";
import { appendSync, writeFileAtomic } from "./fs.ts";
import { readRun } from "./records.ts";

export type EventInput = Pick<EventRecord, "actor" | "action" | "status" | "correlationId"> &
  Partial<Pick<EventRecord, "caseId" | "findingId" | "candidateId" | "fixture">> & {
    detail?: Record<string, unknown>;
    at?: string;
  };

interface EventRow {
  seq: number;
  json: string;
}

const MAX_DETAIL_STRING = 2000;

export function createEvents(ctx: StoreCtx) {
  const path = join(ctx.runDir, "events.jsonl");
  /** Highest seq known to be in events.jsonl (by this store). */
  let jsonlSeq = 0;

  const lastSeq = (): number => ctx.get<{ s: number | null }>("SELECT MAX(seq) AS s FROM events")?.s ?? 0;
  const rows = (): EventRow[] => ctx.all<EventRow>("SELECT seq, json FROM events ORDER BY seq");

  /** Append every committed row the file does not have yet. */
  const flush = (): void => {
    const missing = ctx.all<EventRow>("SELECT seq, json FROM events WHERE seq > ? ORDER BY seq", jsonlSeq);
    if (missing.length === 0) return;
    appendSync(path, missing.map((r) => `${r.json}\n`).join(""));
    jsonlSeq = missing[missing.length - 1]?.seq ?? jsonlSeq;
  };

  const rebuildJsonl = (): void => {
    ctx.assertWritable();
    const all = rows();
    writeFileAtomic(path, all.map((r) => `${r.json}\n`).join(""));
    jsonlSeq = all[all.length - 1]?.seq ?? 0;
  };

  return {
    append(input: EventInput): EventRecord {
      const event = ctx.tx(() => {
        const run = readRun(ctx);
        if (!run) throw new Error("cannot append an event before the run record exists");
        const seq = lastSeq() + 1;
        const at = input.at ?? ctx.now();
        const detail = Object.fromEntries(
          Object.entries(sanitizeDetail(input.detail ?? {})).map(([k, v]) => [
            k,
            typeof v === "string" ? v.slice(0, MAX_DETAIL_STRING) : v,
          ]),
        );
        const record = parseRecord(EventRecord, {
          schemaVersion: SCHEMA_VERSION,
          runId: run.runId,
          seq,
          at,
          elapsedMs: Math.max(0, Date.parse(at) - Date.parse(run.startedAt)),
          actor: input.actor,
          action: input.action,
          status: input.status,
          caseId: input.caseId ?? null,
          findingId: input.findingId ?? null,
          candidateId: input.candidateId ?? null,
          correlationId: input.correlationId,
          detail,
          fixture: input.fixture ?? false,
        });
        ctx.run("INSERT INTO events(seq, json) VALUES(?, ?)", seq, JSON.stringify(record));
        return record;
      });
      // After commit. If this fails the row is still durable and the next append/open catches the file up.
      if (!ctx.inTx) flush();
      return event;
    },

    after(seq: number, limit = 1000): EventRecord[] {
      return ctx
        .all<EventRow>("SELECT seq, json FROM events WHERE seq > ? ORDER BY seq LIMIT ?", seq, limit)
        .map((r) => parseRecord(EventRecord, JSON.parse(r.json)));
    },

    lastSeq,

    /**
     * Make events.jsonl agree with the DB. Rebuilds atomically when the file is missing, has a torn
     * last line or any line differs from the row at its position; appends rows when only behind.
     */
    syncJsonl(): void {
      ctx.assertWritable();
      const all = rows();
      if (!existsSync(path)) return rebuildJsonl();
      const text = readFileSync(path, "utf8");
      if (text.length > 0 && !text.endsWith("\n")) return rebuildJsonl();
      const lines = text.length === 0 ? [] : text.slice(0, -1).split("\n");
      if (lines.length > all.length) return rebuildJsonl();
      for (let i = 0; i < lines.length; i++) {
        if (lines[i] !== all[i]?.json) return rebuildJsonl();
      }
      jsonlSeq = lines.length === 0 ? 0 : (all[lines.length - 1]?.seq ?? 0);
      flush();
    },

    rebuildJsonl,
  };
}

export type EventsApi = ReturnType<typeof createEvents>;
