import { canonicalJson } from "@encore/contracts";
import type { StoreCtx } from "./db.ts";
import { readRun, writeRun } from "./records.ts";

export type WorkflowStatus = "running" | "succeeded" | "failed" | "paused";

export interface WorkflowRow {
  workflowKey: string;
  kind: string;
  status: WorkflowStatus;
  input: unknown;
  output: unknown;
  omegaRunId: string | null;
  startedAt: string;
  updatedAt: string;
  attempts: number;
}

interface DbWorkflow {
  workflow_key: string;
  kind: string;
  status: WorkflowStatus;
  input: string | null;
  output: string | null;
  omega_run_id: string | null;
  started_at: string;
  updated_at: string;
  attempts: number;
}

const COLUMNS = "workflow_key, kind, status, input, output, omega_run_id, started_at, updated_at, attempts";

function toRow(r: DbWorkflow): WorkflowRow {
  return {
    workflowKey: r.workflow_key,
    kind: r.kind,
    status: r.status,
    input: r.input === null ? null : JSON.parse(r.input),
    output: r.output === null ? null : JSON.parse(r.output),
    omegaRunId: r.omega_run_id,
    startedAt: r.started_at,
    updatedAt: r.updated_at,
    attempts: r.attempts,
  };
}

function json(value: unknown): string {
  return canonicalJson(value === undefined ? null : value);
}

/** One row per Omega workflow run unit. */
export function createWorkflows(ctx: StoreCtx) {
  const row = (key: string): DbWorkflow | undefined => ctx.get<DbWorkflow>(`SELECT ${COLUMNS} FROM workflows WHERE workflow_key=?`, key);
  const need = (key: string): DbWorkflow => {
    const r = row(key);
    if (!r) throw new Error(`unknown workflow ${key}`);
    return r;
  };
  return {
    /** Idempotent: an existing row is returned (attempts + 1 while it is still running). */
    start(key: string, kind: string, input: unknown): WorkflowRow {
      return ctx.tx(() => {
        const existing = row(key);
        if (existing) {
          if (existing.status === "running") {
            ctx.run("UPDATE workflows SET attempts=attempts+1, updated_at=? WHERE workflow_key=?", ctx.now(), key);
          }
          return toRow(need(key));
        }
        const at = ctx.now();
        ctx.run(
          `INSERT INTO workflows(workflow_key, kind, status, input, started_at, updated_at, attempts) VALUES(?, ?, 'running', ?, ?, ?, 1)`,
          key,
          kind,
          json(input),
          at,
          at,
        );
        return toRow(need(key));
      });
    },

    finish(key: string, status: WorkflowStatus, output: unknown): WorkflowRow {
      return ctx.tx(() => {
        need(key);
        ctx.run("UPDATE workflows SET status=?, output=?, updated_at=? WHERE workflow_key=?", status, json(output), ctx.now(), key);
        return toRow(need(key));
      });
    },

    /** Record the Omega run ID and add it to `run.omegaRunIds` when new. */
    setOmegaRunId(key: string, omegaRunId: string): WorkflowRow {
      return ctx.tx(() => {
        need(key);
        ctx.run("UPDATE workflows SET omega_run_id=?, updated_at=? WHERE workflow_key=?", omegaRunId, ctx.now(), key);
        const run = readRun(ctx);
        if (run && !run.omegaRunIds.includes(omegaRunId)) {
          writeRun(ctx, { ...run, omegaRunIds: [...run.omegaRunIds, omegaRunId], leaseGeneration: ctx.generation ?? 0 });
        }
        return toRow(need(key));
      });
    },

    get(key: string): WorkflowRow | null {
      const r = row(key);
      return r ? toRow(r) : null;
    },

    list(filter?: { status?: WorkflowStatus }): WorkflowRow[] {
      const rows =
        filter?.status === undefined
          ? ctx.all<DbWorkflow>(`SELECT ${COLUMNS} FROM workflows ORDER BY started_at, rowid`)
          : ctx.all<DbWorkflow>(`SELECT ${COLUMNS} FROM workflows WHERE status=? ORDER BY started_at, rowid`, filter.status);
      return rows.map(toRow);
    },
  };
}

export type WorkflowsApi = ReturnType<typeof createWorkflows>;
