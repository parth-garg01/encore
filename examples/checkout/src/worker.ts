import { Worker, UnrecoverableError } from "bullmq";
import { Redis } from "ioredis";
import type pg from "pg";
import { config, LOCK_DURATION_MS, MAX_STALLED_COUNT, STALLED_INTERVAL_MS } from "./config.ts";
import { createPool, newId } from "./db.ts";
import { hook } from "./lab-hooks.ts";
import type { HookContext } from "./lab-hooks.ts";
import { insertOrder, loadOrderInput } from "./orders.ts";
import { chargeCard } from "./payments.ts";
import { deliverReceipt } from "./receipts.ts";

export interface CheckoutJobData {
  orderId: string;
  messageId: string;
}

export interface CheckoutJobLike {
  id?: string | undefined;
  data: CheckoutJobData;
  attemptsMade: number;
}

export interface CheckoutDeps {
  pool: pg.Pool;
}

export type CheckoutResult =
  { status: "declined"; chargeId: string } | { status: "completed"; chargeId: string; orderRowId: string; receiptId: string };

async function finishAttempt(pool: pg.Pool, attemptId: string, outcome: string): Promise<void> {
  await pool.query("UPDATE job_attempts SET outcome = $2, finished_at = now() WHERE id = $1", [attemptId, outcome]);
}

/**
 * The ordinary checkout sequence: charge -> order -> receipt -> complete.
 *
 * KNOWN DEFECT (deliberate, do not fix here): nothing makes these steps safe to repeat.
 * If the process dies between steps, BullMQ redelivers the job and the charge, order
 * and receipt are produced again.
 */
export async function processCheckoutJob(deps: CheckoutDeps, job: CheckoutJobLike): Promise<CheckoutResult> {
  const { pool } = deps;
  const { orderId, messageId } = job.data;
  const jobId = job.id ?? "";
  const attemptId = newId("att");
  await pool.query(
    `INSERT INTO job_attempts (id, order_id, job_id, message_id, attempt, worker_pid)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [attemptId, orderId, jobId, messageId, job.attemptsMade + 1, process.pid],
  );

  // Errors thrown by hooks are not recorded as attempt errors: a hook failure is a harness event.
  let inHook = false;
  const run = async (name: Parameters<typeof hook>[0], ctx: HookContext): Promise<void> => {
    inHook = true;
    try {
      await hook(name, ctx);
    } finally {
      inHook = false;
    }
  };

  try {
    const input = await loadOrderInput(pool, orderId);
    if (!input) throw new UnrecoverableError(`No accepted input for order ${orderId}`);

    const ctx: HookContext = { orderId, jobId, messageId, attemptId };
    await run("H0", ctx);

    const charge = await chargeCard({
      orderId: input.orderId,
      customerId: input.customerId,
      amountPaise: input.amountPaise,
      currency: input.currency,
      paymentToken: input.paymentToken,
    });
    if (charge.status === "declined") {
      await finishAttempt(pool, attemptId, "declined");
      return { status: "declined", chargeId: charge.chargeId };
    }
    const chargeId = charge.chargeId;

    await run("H2", { ...ctx, chargeId });

    const orderRowId = await insertOrder(pool, {
      orderId: input.orderId,
      customerId: input.customerId,
      amountPaise: input.amountPaise,
      currency: input.currency,
      chargeId,
    });

    await run("H3", { ...ctx, chargeId, orderRowId });

    const receiptId = await deliverReceipt({
      orderId: input.orderId,
      recipient: input.recipient,
      chargeId,
      amountPaise: input.amountPaise,
      currency: input.currency,
    });

    await run("H4", { ...ctx, chargeId, orderRowId, receiptId });

    await finishAttempt(pool, attemptId, "completed");
    return { status: "completed", chargeId, orderRowId, receiptId };
  } catch (err) {
    if (!inHook) await finishAttempt(pool, attemptId, "error").catch(() => undefined);
    throw err;
  }
}

async function main(): Promise<void> {
  const cfg = config();
  const pool = createPool(cfg.databaseUrl);
  const connection = new Redis(cfg.redisUrl, { maxRetriesPerRequest: null });
  const worker = new Worker<CheckoutJobData>(cfg.queueName, (job) => processCheckoutJob({ pool }, job), {
    prefix: cfg.queuePrefix,
    connection,
    concurrency: cfg.workerConcurrency,
    lockDuration: LOCK_DURATION_MS,
    stalledInterval: STALLED_INTERVAL_MS,
    maxStalledCount: MAX_STALLED_COUNT,
  });
  worker.on("error", (err) => {
    console.error("worker error:", err.message);
  });

  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    try {
      await worker.close();
      await pool.end();
      connection.disconnect();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());

  await worker.waitUntilReady();
  console.log(JSON.stringify({ ready: true, pid: process.pid }));
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
