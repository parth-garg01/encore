import http from "node:http";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import type pg from "pg";
import { z } from "zod";
import { config, JOB_ATTEMPTS, JOB_BACKOFF } from "./config.ts";
import { createPool, newId } from "./db.ts";
import { loadOrderInput } from "./orders.ts";
import type { OrderInputRow } from "./orders.ts";

// Local copy of the OrderInput contract: the target is standalone and does not import @encore/contracts.
const OrderInputSchema = z.object({
  orderId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  customerId: z.string().regex(/^cust_[A-Za-z0-9_-]{1,60}$/),
  amountPaise: z.number().int().positive().max(10_000_000),
  currency: z.string().regex(/^[A-Z]{3}$/),
  paymentToken: z.enum(["tok_ok", "tok_decline"]).default("tok_ok"),
  recipient: z.string().regex(/^[a-z0-9._-]+@example\.test$/),
});

export type ValidatedOrder = z.infer<typeof OrderInputSchema>;

export type ValidationResult = { ok: true; value: ValidatedOrder } | { ok: false; issues: string[] };

/** Pure validation of a raw order body. */
export function validateOrderInput(raw: unknown): ValidationResult {
  const parsed = OrderInputSchema.safeParse(raw);
  if (parsed.success) return { ok: true, value: parsed.data };
  return { ok: false, issues: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) };
}

export interface QueueLike {
  add(name: string, data: { orderId: string; messageId: string }, opts: Record<string, unknown>): Promise<unknown>;
}

export interface ApiDeps {
  pool: pg.Pool;
  queue: QueueLike;
}

export type SubmitResult =
  | { status: "invalid"; issues: string[] }
  | { status: "accepted"; orderId: string; messageId: string; jobId: string }
  | { status: "exists"; orderId: string }
  | { status: "conflict"; orderId: string; reason: string };

export type DeliveryResult = { status: "enqueued"; orderId: string; messageId: string; jobId: string } | { status: "not-found" };

async function enqueue(deps: ApiDeps, orderId: string, messageId: string): Promise<void> {
  await deps.queue.add(
    "checkout",
    { orderId, messageId },
    {
      jobId: messageId,
      attempts: JOB_ATTEMPTS,
      backoff: JOB_BACKOFF,
      removeOnComplete: false,
      removeOnFail: false,
    },
  );
}

function diffFields(stored: OrderInputRow, input: ValidatedOrder): string[] {
  const fields: string[] = [];
  if (stored.customerId !== input.customerId) fields.push("customerId");
  if (stored.amountPaise !== input.amountPaise) fields.push("amountPaise");
  if (stored.currency !== input.currency) fields.push("currency");
  if (stored.paymentToken !== input.paymentToken) fields.push("paymentToken");
  if (stored.recipient !== input.recipient) fields.push("recipient");
  return fields;
}

export async function submitOrder(deps: ApiDeps, raw: unknown): Promise<SubmitResult> {
  const v = validateOrderInput(raw);
  if (!v.ok) return { status: "invalid", issues: v.issues };
  const input = v.value;

  const messageId = newId("msg");
  const client = await deps.pool.connect();
  let inserted: boolean;
  try {
    await client.query("BEGIN");
    const res = await client.query(
      `INSERT INTO order_inputs (order_id, customer_id, amount_paise, currency, payment_token, recipient)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (order_id) DO NOTHING
       RETURNING order_id`,
      [input.orderId, input.customerId, input.amountPaise, input.currency, input.paymentToken, input.recipient],
    );
    inserted = (res.rowCount ?? 0) > 0;
    if (inserted) {
      await client.query("INSERT INTO queue_messages (message_id, order_id, job_id) VALUES ($1, $2, $3)", [
        messageId,
        input.orderId,
        messageId,
      ]);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }

  if (inserted) {
    await enqueue(deps, input.orderId, messageId);
    return { status: "accepted", orderId: input.orderId, messageId, jobId: messageId };
  }

  // Lost the race or a repeat: the primary key decided; compare against the stored row.
  const stored = await loadOrderInput(deps.pool, input.orderId);
  if (!stored) throw new Error(`Order ${input.orderId} vanished after conflict`);
  const different = diffFields(stored, input);
  if (different.length === 0) return { status: "exists", orderId: input.orderId };
  return {
    status: "conflict",
    orderId: input.orderId,
    reason: `Order id already used with different ${different.join(", ")}`,
  };
}

/** Enqueue an additional, different queue message for an already accepted order. */
export async function enqueueDelivery(deps: ApiDeps, orderId: string): Promise<DeliveryResult> {
  const stored = await loadOrderInput(deps.pool, orderId);
  if (!stored) return { status: "not-found" };
  const messageId = newId("msg");
  await deps.pool.query("INSERT INTO queue_messages (message_id, order_id, job_id) VALUES ($1, $2, $3)", [messageId, orderId, messageId]);
  await enqueue(deps, orderId, messageId);
  return { status: "enqueued", orderId, messageId, jobId: messageId };
}

const MAX_BODY_BYTES = 64 * 1024;

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const type = req.headers["content-type"] ?? "";
  if (!/^application\/json\b/i.test(type)) throw new HttpError(415, "content-type must be application/json");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "body too large");
    chunks.push(buf);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "invalid JSON");
  }
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

export function createApiServer(deps: ApiDeps): http.Server {
  return http.createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const method = req.method ?? "GET";
        if (method === "GET" && url.pathname === "/health") return send(res, 200, { ok: true });
        if (method === "POST" && url.pathname === "/orders") {
          const r = await submitOrder(deps, await readJson(req));
          const code = { invalid: 400, accepted: 202, exists: 200, conflict: 409 }[r.status];
          return send(res, code, r);
        }
        const m = /^\/orders\/([A-Za-z0-9_-]{1,64})\/deliveries$/.exec(url.pathname);
        if (method === "POST" && m?.[1]) {
          const r = await enqueueDelivery(deps, m[1]);
          return send(res, r.status === "enqueued" ? 202 : 404, r);
        }
        return send(res, 404, { error: "not_found" });
      } catch (err) {
        if (err instanceof HttpError) return send(res, err.status, { error: err.message });
        console.error(err);
        return send(res, 500, { error: "internal_error" });
      }
    })();
  });
}

async function main(): Promise<void> {
  const cfg = config();
  const pool = createPool(cfg.databaseUrl);
  const connection = new Redis(cfg.redisUrl, { maxRetriesPerRequest: null });
  const queue = new Queue(cfg.queueName, { prefix: cfg.queuePrefix, connection });
  const server = createApiServer({ pool, queue: queue as unknown as QueueLike });

  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    try {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await queue.close();
      await pool.end();
      connection.disconnect();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());

  await new Promise<void>((resolve) => server.listen(cfg.apiPort, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : cfg.apiPort;
  console.log(JSON.stringify({ ready: true, port, pid: process.pid }));
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
