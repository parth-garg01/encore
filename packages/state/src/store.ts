import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { RunSnapshot } from "@encore/contracts";
import { migrate, openDb, StoreCtx } from "./db.ts";
import { createCheckpoints } from "./checkpoints.ts";
import { createEvents } from "./events.ts";
import { createJournal } from "./journal.ts";
import { createLease } from "./lease.ts";
import {
  createCandidates,
  createCapabilities,
  createCases,
  createCounters,
  createFindings,
  createObservations,
  createRuns,
  readRun,
} from "./records.ts";
import { createWorkflows } from "./workflows.ts";

export interface OpenOptions {
  readOnly?: boolean;
  clock?: () => number;
}

export type RunStore = ReturnType<typeof buildStore>;

function buildStore(ctx: StoreCtx) {
  const events = createEvents(ctx);
  const runs = createRuns(ctx);
  const cases = createCases(ctx);
  const observations = createObservations(ctx);
  const findings = createFindings(ctx);
  const candidates = createCandidates(ctx);
  const capabilities = createCapabilities(ctx);
  const counters = createCounters(ctx);
  const checkpoints = createCheckpoints(ctx);

  return {
    runDir: ctx.runDir,
    readOnly: ctx.readOnly,
    /** Lease generation held by this store, or null. */
    get generation(): number | null {
      return ctx.generation;
    },
    lease: createLease(ctx),
    runs,
    cases,
    observations,
    findings,
    candidates,
    capabilities,
    counters,
    events,
    journal: createJournal(ctx),
    workflows: createWorkflows(ctx),
    checkpoints,

    /**
     * Run several writes in one transaction. Events appended inside reach events.jsonl with the next append (or open).
     */
    transaction<T>(fn: () => T): T {
      return ctx.tx(fn);
    },

    /** Everything the report and dashboard need, read from one consistent database snapshot. */
    snapshot(): RunSnapshot {
      const counts = (): Record<string, number> => counters.get();
      return ctx.readTx(() => {
        const run = readRun(ctx);
        if (!run) throw new Error("cannot snapshot a run that has no run record");
        const c = counts();
        return {
          run,
          cases: cases.list(),
          observations: observations.list(),
          findings: findings.list(),
          candidates: candidates.list(),
          events: events.after(0, Number.MAX_SAFE_INTEGER),
          capabilities: capabilities.list(),
          checkpoints: checkpoints.list().map(({ generation, at, digest, step }) => ({ generation, at, digest, step })),
          counters: { modelCalls: c["modelCalls"] ?? 0, resumes: c["resumes"] ?? 0, reusedOperations: c["reusedOperations"] ?? 0 },
          runDir: realpathSync(ctx.runDir),
        };
      });
    },

    close(): void {
      ctx.db.close();
    },
  };
}

/** Open (creating when needed) the run store in `runDir`. */
export function openRunStore(runDir: string, opts: OpenOptions = {}): RunStore {
  const readOnly = opts.readOnly === true;
  if (!readOnly) {
    mkdirSync(runDir, { recursive: true });
    mkdirSync(join(runDir, "checkpoints"), { recursive: true });
  }
  const db = openDb(join(runDir, "state.sqlite"), readOnly);
  const ctx = new StoreCtx(db, runDir, opts.clock ?? Date.now, readOnly);
  try {
    migrate(ctx);
    const store = buildStore(ctx);
    if (!readOnly) {
      store.events.syncJsonl();
      // A takeover must re-read events.jsonl: the previous holder may have appended since we opened.
      ctx.onAcquire = () => store.events.syncJsonl();
    }
    return store;
  } catch (err) {
    db.close();
    throw err;
  }
}
