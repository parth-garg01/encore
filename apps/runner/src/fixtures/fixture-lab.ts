// FIXTURE: development/test only, never qualifying.
import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { nowIso, SCHEMA_VERSION } from "@encore/contracts";
import type { CaseRecord, EffectCounts, Invariant, InvariantResult, LabAdapter, Observation } from "@encore/contracts";
import { writeFileAtomic } from "@encore/state";

export const fixture = true;

export interface FixtureLabOptions {
  /** Time one case takes, in ms. */
  delayMs?: number;
  /** The no-fault control fails (a broken environment): every case must be blocked. */
  brokenControl?: boolean;
}

export interface FixtureLabStats {
  active: number;
  maxActive: number;
  executions: number;
}

export type FixtureLab = LabAdapter & { fixture: true; stats: FixtureLabStats };

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      },
      { once: true },
    );
  });
}

function appendDurable(path: string, line: string): void {
  appendFileSync(path, line);
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

interface Verdict {
  fail: boolean;
  charges: number;
  orders: number;
  receipts: number;
  reason: string;
}

function decide(c: CaseRecord, kind: "control" | "exercise" | "replay", defective: boolean, brokenControl: boolean): Verdict {
  const ok: Verdict = { fail: false, charges: 1, orders: 1, receipts: 1, reason: "FIXTURE: every invariant held" };
  if (kind === "control") {
    return brokenControl ? { fail: true, charges: 2, orders: 1, receipts: 1, reason: "FIXTURE: broken control environment" } : ok;
  }
  if (c.revision === "candidate") {
    return defective && kind === "replay"
      ? { fail: true, charges: 2, orders: 1, receipts: 1, reason: "FIXTURE: defective candidate still double-charges" }
      : { ...ok, reason: "FIXTURE: candidate revision passed" };
  }
  switch (c.hook) {
    case "H1":
    case "H2":
    case "H3":
      return { fail: true, charges: 2, orders: 1, receipts: 1, reason: `FIXTURE: order A charged 2 times after ${c.hook}` };
    case "H4":
      return { fail: true, charges: 2, orders: 2, receipts: 2, reason: "FIXTURE: order A charged, stored and receipted 2 times after H4" };
    default:
      return ok;
  }
}

/** FIXTURE ONLY: an in-process lab that fabricates deterministic observations. */
export function createFixtureLab(opts: FixtureLabOptions = {}): FixtureLab {
  const delayMs = opts.delayMs ?? 300;
  const stats: FixtureLabStats = { active: 0, maxActive: 0, executions: 0 };

  return {
    adapterId: "bullmq-checkout@1",
    fixture: true,
    stats,
    async up() {
      return { services: { fixture: "in-process" } };
    },
    async down() {
      return { removed: [] };
    },
    async runCase({ runId, caseRecord, kind, sourceDir, artifactDir, signal }) {
      stats.active += 1;
      stats.maxActive = Math.max(stats.maxActive, stats.active);
      try {
        const started = Date.now();
        await sleep(delayMs, signal);
        mkdirSync(artifactDir, { recursive: true });
        const attempt = caseRecord.attempt;
        const defective = existsSync(join(sourceDir, "DEFECTIVE"));
        const v = decide(caseRecord, kind, defective, opts.brokenControl === true);
        appendDurable(
          join(artifactDir, "executions.jsonl"),
          `${JSON.stringify({ caseId: caseRecord.caseId, kind, attempt, revision: caseRecord.revision, pid: process.pid })}\n`,
        );
        stats.executions += 1;

        const at = nowIso();
        const counts: EffectCounts[] = caseRecord.inputs.map((o, index) => {
          const declined = o.paymentToken === "tok_decline";
          const hit = index === 0 && v.fail;
          return {
            orderId: o.orderId,
            charges: declined ? 0 : hit ? v.charges : 1,
            successfulCharges: declined ? 0 : hit ? v.charges : 1,
            orders: declined ? 0 : hit ? v.orders : 1,
            receipts: declined ? 0 : hit ? v.receipts : 1,
            attempts: 1,
          };
        });
        const perOrder: [Invariant, keyof EffectCounts][] = [
          ["one-charge-per-order", "charges"],
          ["one-order-per-order", "orders"],
          ["one-receipt-per-order", "receipts"],
        ];
        const invariants: InvariantResult[] = [];
        for (const invariant of caseRecord.expectedInvariants) {
          const field = perOrder.find(([name]) => name === invariant)?.[1];
          if (field === undefined) {
            invariants.push({ invariant, orderId: null, ok: true, expected: "holds", observed: "held (fixture)" });
            continue;
          }
          for (const [i, o] of caseRecord.inputs.entries()) {
            if (o.paymentToken === "tok_decline") continue;
            const n = counts[i]?.[field] ?? 0;
            invariants.push({ invariant, orderId: o.orderId, ok: n === 1, expected: `1 ${field}`, observed: `${n} ${field}` });
          }
        }
        const hooked = caseRecord.hook !== null && kind !== "control";
        const observation: Observation = {
          schemaVersion: SCHEMA_VERSION,
          runId,
          at,
          correlationId: `${caseRecord.caseId}:${kind}:${attempt}`,
          caseId: caseRecord.caseId,
          attempt,
          kind,
          revision: caseRecord.revision,
          sourceSha: caseRecord.sourceSha,
          workerIdentity: "fixture-worker",
          barrierEvents: hooked && caseRecord.hook ? [{ hook: caseRecord.hook, at, workerPid: null, exitObserved: true }] : [],
          hookReached: hooked ? true : null,
          persistedRowIds: {
            charges: counts.flatMap((c) => Array.from({ length: c.charges }, (_, n) => `charge_${c.orderId}_${n + 1}`)),
            orders: counts.flatMap((c) => Array.from({ length: c.orders }, (_, n) => `order_${c.orderId}_${n + 1}`)),
            receipts: counts.flatMap((c) => Array.from({ length: c.receipts }, (_, n) => `receipt_${c.orderId}_${n + 1}`)),
            attempts: counts.map((c) => `attempt_${c.orderId}_1`),
          },
          counts,
          invariants,
          finalJobStates: caseRecord.inputs.map((o) => ({ orderId: o.orderId, jobId: `job_${o.orderId}`, state: "completed" as const })),
          elapsedMs: Math.max(0, Date.now() - started),
          artifactHashes: {},
          verdict: v.fail ? "fail" : "pass",
          verdictReason: v.reason,
          serviceVersions: { fixture: "1" },
        };
        writeFileAtomic(join(artifactDir, `observation-${kind}-${attempt}.json`), `${JSON.stringify(observation, null, 2)}\n`);
        return observation;
      } finally {
        stats.active -= 1;
      }
    },
  };
}
