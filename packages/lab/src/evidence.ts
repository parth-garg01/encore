import { DatabaseSync } from "node:sqlite";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import pg from "pg";
import type { FinalJobState } from "@encore/contracts";
import type { AttemptRow, ChargeRow, JobStateRow, OrderRow, ReceiptRow, StoredInputRow } from "./invariants.ts";

// Independent reads (PRD 6.3): everything here comes from the stores themselves, never from the worker.

export interface Evidence {
  storedInputs: StoredInputRow[];
  charges: ChargeRow[];
  orders: OrderRow[];
  receipts: ReceiptRow[];
  attempts: AttemptRow[];
  messages: Array<{ messageId: string; orderId: string; jobId: string }>;
  jobs: JobStateRow[];
}

export interface CollectEvidenceOptions {
  databaseUrl: string;
  ledgerPath: string;
  redisUrl: string;
  prefix: string;
  queueName: string;
  /** Jobs the harness knows about in addition to the `queue_messages` table. */
  extraJobs: Array<{ orderId: string; jobId: string }>;
  timedOut: boolean;
}

const PG_CONNECT_TIMEOUT_MS = 5000;
const PG_QUERY_TIMEOUT_MS = 15_000;
const REDIS_OP_TIMEOUT_MS = 8000;

const noop = (): void => undefined;

export function emptyEvidence(): Evidence {
  return { storedInputs: [], charges: [], orders: [], receipts: [], attempts: [], messages: [], jobs: [] };
}

/** Rejects after `ms`; the original promise keeps running but its failure is swallowed. */
export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  p.catch(noop);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

export function mapJobState(state: string, failedReason: string | undefined, timedOut: boolean): FinalJobState {
  switch (state) {
    case "completed":
      return "completed";
    case "failed":
      return failedReason !== undefined && /stall/i.test(failedReason) ? "stalled" : "failed";
    case "active":
      return timedOut ? "timeout" : "active";
    case "waiting":
    case "delayed":
    case "prioritized":
    case "waiting-children":
    case "wait":
      return timedOut ? "timeout" : "waiting";
    default:
      return "missing";
  }
}

type Row = Record<string, unknown>;

function iso(v: unknown): string {
  return v instanceof Date ? v.toISOString() : String(v);
}

function nullableString(v: unknown): string | null {
  return v === null || v === undefined ? null : String(v);
}

function nullableNumber(v: unknown): number | null {
  return v === null || v === undefined ? null : Number(v);
}

interface AppRows {
  storedInputs: StoredInputRow[];
  orders: OrderRow[];
  attempts: AttemptRow[];
  messages: Array<{ messageId: string; orderId: string; jobId: string }>;
}

/** The target application's tables, in the order the rows were written. */
export async function readAppTables(databaseUrl: string): Promise<AppRows> {
  const client = new pg.Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: PG_CONNECT_TIMEOUT_MS,
    query_timeout: PG_QUERY_TIMEOUT_MS,
  });
  client.on("error", noop);
  await client.connect();
  try {
    const inputs = await client.query<Row>("SELECT * FROM order_inputs ORDER BY created_at, order_id");
    const orders = await client.query<Row>("SELECT * FROM orders ORDER BY created_at, id");
    const attempts = await client.query<Row>("SELECT * FROM job_attempts ORDER BY started_at, id");
    const messages = await client.query<Row>("SELECT * FROM queue_messages ORDER BY enqueued_at, message_id");
    return {
      storedInputs: inputs.rows.map((r) => ({
        orderId: String(r.order_id),
        customerId: String(r.customer_id),
        amountPaise: Number(r.amount_paise),
        currency: String(r.currency),
        paymentToken: String(r.payment_token),
        recipient: String(r.recipient),
      })),
      orders: orders.rows.map((r) => ({
        id: String(r.id),
        orderId: String(r.order_id),
        customerId: String(r.customer_id),
        amountPaise: Number(r.amount_paise),
        currency: String(r.currency),
        chargeId: String(r.charge_id),
        createdAt: iso(r.created_at),
      })),
      attempts: attempts.rows.map((r) => ({
        id: String(r.id),
        orderId: String(r.order_id),
        jobId: String(r.job_id),
        messageId: nullableString(r.message_id),
        attempt: Number(r.attempt),
        workerPid: Number(r.worker_pid),
        outcome: nullableString(r.outcome),
      })),
      messages: messages.rows.map((r) => ({ messageId: String(r.message_id), orderId: String(r.order_id), jobId: String(r.job_id) })),
    };
  } finally {
    await client.end().catch(noop);
  }
}

/** The provider ledger, opened read-only, ordered by insertion. */
export function readLedger(ledgerPath: string): { charges: ChargeRow[]; receipts: ReceiptRow[] } {
  const db = new DatabaseSync(ledgerPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const charges = (db.prepare("SELECT * FROM charges ORDER BY seq").all() as Row[]).map((r): ChargeRow => ({
      id: String(r.id),
      orderRef: nullableString(r.order_ref),
      customerId: String(r.customer_id),
      amountPaise: Number(r.amount_paise),
      currency: String(r.currency),
      status: r.status === "declined" ? "declined" : "succeeded",
      idempotencyKey: nullableString(r.idempotency_key),
      createdAt: String(r.created_at),
    }));
    const receipts = (db.prepare("SELECT * FROM receipts ORDER BY seq").all() as Row[]).map((r): ReceiptRow => ({
      id: String(r.id),
      orderRef: String(r.order_ref),
      recipient: String(r.recipient),
      chargeId: nullableString(r.charge_id),
      amountPaise: nullableNumber(r.amount_paise),
      currency: nullableString(r.currency),
      idempotencyKey: nullableString(r.idempotency_key),
      createdAt: String(r.created_at),
    }));
    return { charges, receipts };
  } finally {
    db.close();
  }
}

export interface ObservedJob {
  orderId: string;
  jobId: string;
  /** Raw BullMQ state, or "missing". */
  state: string;
  failedReason: string | undefined;
}

export interface QueueObserver {
  states(jobs: Array<{ orderId: string; jobId: string }>): Promise<ObservedJob[]>;
  /** Removes every key of this queue prefix. Call only after the evidence was collected. */
  obliterate(): Promise<void>;
  close(): Promise<void>;
}

export function openQueueObserver(o: { redisUrl: string; prefix: string; queueName: string }): QueueObserver {
  const connection = new Redis(o.redisUrl, { maxRetriesPerRequest: null });
  connection.on("error", noop);
  const queue = new Queue(o.queueName, { prefix: o.prefix, connection });
  queue.on("error", noop);
  return {
    async states(jobs) {
      const seen = new Set<string>();
      const unique = jobs.filter((j) => (seen.has(j.jobId) ? false : (seen.add(j.jobId), true)));
      return withTimeout(
        Promise.all(
          unique.map(async (j): Promise<ObservedJob> => {
            const job = await queue.getJob(j.jobId);
            if (!job) return { orderId: j.orderId, jobId: j.jobId, state: "missing", failedReason: undefined };
            return { orderId: j.orderId, jobId: j.jobId, state: await job.getState(), failedReason: job.failedReason };
          }),
        ),
        REDIS_OP_TIMEOUT_MS,
        "reading job states",
      );
    },
    async obliterate() {
      await withTimeout(queue.obliterate({ force: true }), 15_000, "obliterating the queue");
    },
    async close() {
      await withTimeout(queue.close(), 3000, "closing the queue").catch(noop);
      connection.disconnect();
    },
  };
}

export async function collectEvidence(o: CollectEvidenceOptions): Promise<Evidence> {
  const app = await readAppTables(o.databaseUrl);
  const ledger = readLedger(o.ledgerPath);

  const jobIds = new Map<string, { orderId: string; jobId: string }>();
  for (const m of app.messages) jobIds.set(m.jobId, { orderId: m.orderId, jobId: m.jobId });
  for (const j of o.extraJobs) if (!jobIds.has(j.jobId)) jobIds.set(j.jobId, j);

  const observer = openQueueObserver({ redisUrl: o.redisUrl, prefix: o.prefix, queueName: o.queueName });
  let jobs: JobStateRow[];
  try {
    const observed = await observer.states([...jobIds.values()]);
    jobs = observed.map((j) => ({ orderId: j.orderId, jobId: j.jobId, state: mapJobState(j.state, j.failedReason, o.timedOut) }));
  } finally {
    await observer.close();
  }

  return {
    storedInputs: app.storedInputs,
    charges: ledger.charges,
    orders: app.orders,
    receipts: ledger.receipts,
    attempts: app.attempts,
    messages: app.messages,
    jobs,
  };
}
