import { hostname } from "node:os";
import type { StoreCtx } from "./db.ts";
import { LeaseHeldError } from "./errors.ts";

export interface LeaseRow {
  owner: string;
  pid: number;
  host: string;
  generation: number;
  heartbeatAt: number;
  expiresAt: number;
}

interface DbLease {
  owner: string;
  pid: number;
  host: string;
  generation: number;
  heartbeat_at: number;
  expires_at: number;
}

/** True unless the OS says the process does not exist (ESRCH). EPERM means it exists. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export function createLease(ctx: StoreCtx) {
  return {
    acquire(opts: { owner: string; ttlMs?: number; pid?: number; host?: string }): { generation: number } {
      ctx.assertWritable();
      const ttlMs = opts.ttlMs ?? 15000;
      const pid = opts.pid ?? process.pid;
      const host = opts.host ?? hostname();
      const generation = ctx.tx(
        () => {
          const now = ctx.clock();
          const row = ctx.get<DbLease>("SELECT owner, pid, host, generation, heartbeat_at, expires_at FROM lease WHERE id=1");
          let next = 1;
          if (row) {
            const expired = row.expires_at < now;
            const sameOwner = row.owner === opts.owner;
            const ownerDead = row.host === host && !pidAlive(row.pid);
            if (!expired && !sameOwner && !ownerDead) throw new LeaseHeldError(row.owner, row.pid, row.expires_at);
            next = row.generation + 1;
          }
          ctx.run(
            `INSERT INTO lease(id, owner, pid, host, generation, heartbeat_at, expires_at) VALUES(1, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET owner=excluded.owner, pid=excluded.pid, host=excluded.host,
               generation=excluded.generation, heartbeat_at=excluded.heartbeat_at, expires_at=excluded.expires_at`,
            opts.owner,
            pid,
            host,
            next,
            now,
            now + ttlMs,
          );
          return next;
        },
        { checkLease: false },
      );
      ctx.generation = generation;
      ctx.leaseOwner = opts.owner;
      ctx.leaseTtlMs = ttlMs;
      ctx.onAcquire?.();
      return { generation };
    },

    /** Extend the lease; throws StaleWriterError when someone else took over. */
    heartbeat(): void {
      ctx.tx(
        () => {
          ctx.checkLease();
          const now = ctx.clock();
          ctx.run("UPDATE lease SET heartbeat_at=?, expires_at=? WHERE id=1", now, now + ctx.leaseTtlMs);
        },
        { checkLease: false },
      );
    },

    /** Give the lease up (expires_at = 0) when we still own it. */
    release(): void {
      ctx.tx(
        () => {
          const row = ctx.get<{ generation: number }>("SELECT generation FROM lease WHERE id=1");
          if (row && ctx.generation !== null && row.generation === ctx.generation) ctx.run("UPDATE lease SET expires_at=0 WHERE id=1");
        },
        { checkLease: false },
      );
    },

    current(): LeaseRow | null {
      const row = ctx.get<DbLease>("SELECT owner, pid, host, generation, heartbeat_at, expires_at FROM lease WHERE id=1");
      return row
        ? {
            owner: row.owner,
            pid: row.pid,
            host: row.host,
            generation: row.generation,
            heartbeatAt: row.heartbeat_at,
            expiresAt: row.expires_at,
          }
        : null;
    },
  };
}

export type LeaseApi = ReturnType<typeof createLease>;
