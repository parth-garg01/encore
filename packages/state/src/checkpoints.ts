import { mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, sha256 } from "@encore/contracts";
import type { StoreCtx } from "./db.ts";
import { CheckpointCorruptError, CheckpointMismatchError } from "./errors.ts";
import { writeFileAtomic } from "./fs.ts";

export interface CheckpointInfo {
  generation: number;
  at: string;
  digest: string;
  step: string;
  workflowKey: string;
}

interface CheckpointBody {
  version: 1;
  generation: number;
  workflowKey: string;
  workflowFingerprint: string;
  step: string;
  at: string;
  digest: string;
  checkpoint: unknown;
}

interface DbCheckpoint {
  generation: number;
  workflow_key: string;
  workflow_fingerprint: string;
  step: string;
  digest: string;
  at: string;
  json: string;
}

const KEEP_PER_KEY = 2;

/** Parse and verify a stored body; returns null when it is not a valid, self-consistent checkpoint. */
function verifyBody(text: string, expect: { generation: number; workflowKey: string; digest: string }): CheckpointBody | null {
  try {
    const body = JSON.parse(text) as Partial<CheckpointBody> | null;
    if (!body || typeof body !== "object") return null;
    if (
      body.version !== 1 ||
      body.generation !== expect.generation ||
      body.workflowKey !== expect.workflowKey ||
      typeof body.workflowFingerprint !== "string" ||
      typeof body.step !== "string" ||
      typeof body.at !== "string" ||
      typeof body.digest !== "string" ||
      !("checkpoint" in body)
    ) {
      return null;
    }
    if (body.digest !== expect.digest || sha256(canonicalJson(body.checkpoint)) !== body.digest) return null;
    return body as CheckpointBody;
  } catch {
    return null;
  }
}

export function createCheckpoints(ctx: StoreCtx) {
  const dir = join(ctx.runDir, "checkpoints");
  const fileFor = (generation: number): string => join(dir, `gen-${generation}.json`);
  const nextGeneration = (): number => (ctx.get<{ g: number | null }>("SELECT MAX(generation) AS g FROM checkpoints")?.g ?? 0) + 1;

  return {
    /** File first (tmp + fsync + rename), then the DB row; keeps at most two generations per workflow key. */
    save(input: {
      workflowKey: string;
      workflowFingerprint: string;
      step: string;
      checkpoint: unknown;
      /** Called after the generation file is written and before the DB commit (crash-window hook for tests). */
      beforeCommit?: () => void;
    }): { generation: number; digest: string } {
      ctx.assertWritable();
      // A stale writer must not even write the file.
      ctx.checkLease();
      const generation = nextGeneration();
      const checkpoint = input.checkpoint === undefined ? null : input.checkpoint;
      const digest = sha256(canonicalJson(checkpoint));
      const at = ctx.now();
      const body: CheckpointBody = {
        version: 1,
        generation,
        workflowKey: input.workflowKey,
        workflowFingerprint: input.workflowFingerprint,
        step: input.step,
        at,
        digest,
        checkpoint,
      };
      const text = JSON.stringify(body);
      mkdirSync(dir, { recursive: true });
      writeFileAtomic(fileFor(generation), text);
      try {
        input.beforeCommit?.();
        ctx.tx(() => {
          ctx.run(
            `INSERT INTO checkpoints(generation, workflow_key, workflow_fingerprint, version, step, digest, at, json)
             VALUES(?, ?, ?, 1, ?, ?, ?, ?)`,
            generation,
            input.workflowKey,
            input.workflowFingerprint,
            input.step,
            digest,
            at,
            text,
          );
        });
      } catch (err) {
        try {
          unlinkSync(fileFor(generation));
        } catch {
          // best effort
        }
        throw err;
      }
      // Trim after the commit: older generations of this key.
      const stale = ctx.tx(() => {
        const old = ctx.all<{ generation: number }>(
          "SELECT generation FROM checkpoints WHERE workflow_key=? ORDER BY generation DESC LIMIT -1 OFFSET ?",
          input.workflowKey,
          KEEP_PER_KEY,
        );
        for (const o of old) ctx.run("DELETE FROM checkpoints WHERE generation=?", o.generation);
        return old.map((o) => o.generation);
      });
      for (const g of stale) {
        try {
          unlinkSync(fileFor(g));
        } catch {
          // already gone
        }
      }
      return { generation, digest };
    },

    /**
     * Newest valid generation for the key. Verifies the DB copy first, then the file copy; falls back
     * to the previous generation when both fail. Never resumes a checkpoint of another workflow.
     */
    loadLatest(workflowKey: string, expectedFingerprint: string): { checkpoint: unknown; generation: number; fellBack: boolean } | null {
      const rows = ctx.all<DbCheckpoint>(
        "SELECT generation, workflow_key, workflow_fingerprint, step, digest, at, json FROM checkpoints WHERE workflow_key=? ORDER BY generation DESC",
        workflowKey,
      );
      if (rows.length === 0) return null;
      for (const [index, r] of rows.entries()) {
        const expect = { generation: r.generation, workflowKey, digest: r.digest };
        let body = verifyBody(r.json, expect);
        if (!body) {
          try {
            body = verifyBody(readFileSync(fileFor(r.generation), "utf8"), expect);
          } catch {
            body = null;
          }
        }
        if (!body) continue;
        if (body.workflowFingerprint !== expectedFingerprint) {
          throw new CheckpointMismatchError(workflowKey, expectedFingerprint, body.workflowFingerprint);
        }
        return { checkpoint: body.checkpoint, generation: body.generation, fellBack: index > 0 };
      }
      throw new CheckpointCorruptError(workflowKey, `${rows.length} generation(s) failed digest verification`);
    },

    list(): CheckpointInfo[] {
      return ctx
        .all<DbCheckpoint>("SELECT generation, workflow_key, step, digest, at FROM checkpoints ORDER BY generation")
        .map((r) => ({ generation: r.generation, at: r.at, digest: r.digest, step: r.step, workflowKey: r.workflow_key }));
    },
  };
}

export type CheckpointsApi = ReturnType<typeof createCheckpoints>;
