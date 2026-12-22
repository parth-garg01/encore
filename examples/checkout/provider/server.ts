// PROTECTED: mock payment provider and receipt sink. Run as `node provider/server.ts`.
import http from "node:http";
import { createCharge, createReceipt, getCharge, listCharges, openLedger } from "./ledger.ts";
import type { Charge, Receipt } from "./ledger.ts";

const MAX_BODY_BYTES = 64 * 1024;
const KEY_RE = /^[A-Za-z0-9:_-]{1,200}$/;

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "body too large");
    chunks.push(buf);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new HttpError(400, "body must be an object");
  return parsed as Record<string, unknown>;
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

function idempotencyKey(req: http.IncomingMessage): string | null {
  const h = req.headers["idempotency-key"];
  if (h === undefined) return null;
  const v = Array.isArray(h) ? h[0] : h;
  if (v === undefined || !KEY_RE.test(v)) throw new HttpError(400, "invalid Idempotency-Key");
  return v;
}

const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isPosInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;

function chargeJson(c: Charge, replayed: boolean): Record<string, unknown> {
  return {
    id: c.id,
    status: c.status,
    orderId: c.orderRef,
    customerId: c.customerId,
    amountPaise: c.amountPaise,
    currency: c.currency,
    createdAt: c.createdAt,
    replayed,
  };
}

function receiptJson(r: Receipt, replayed: boolean): Record<string, unknown> {
  return {
    id: r.id,
    orderId: r.orderRef,
    recipient: r.recipient,
    chargeId: r.chargeId,
    amountPaise: r.amountPaise,
    currency: r.currency,
    createdAt: r.createdAt,
    replayed,
  };
}

async function callBarrier(name: string, ctx: Record<string, string>): Promise<void> {
  const base = process.env.ENCORE_BARRIER_URL;
  if (!base) return;
  try {
    const res = await fetch(`${base}/barrier`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hook: name, ctx, pid: process.pid, labId: process.env.ENCORE_LAB_ID ?? null }),
      signal: AbortSignal.timeout(300_000),
    });
    if (!res.ok) console.error(`barrier ${name} returned ${res.status}`);
  } catch (err) {
    console.error(`barrier ${name} failed:`, err);
  }
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function main(): void {
  const ledgerPath = process.env.PROVIDER_LEDGER;
  if (!ledgerPath) throw new Error("Missing required environment variable PROVIDER_LEDGER");
  const port = Number(process.env.PROVIDER_PORT || 0);
  const delayMs = Number(process.env.PROVIDER_DELAY_MS || 0);
  const db = openLedger(ledgerPath);

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const method = req.method ?? "GET";
        if (method === "GET" && url.pathname === "/health") return send(res, 200, { ok: true });

        if (method === "POST" && url.pathname === "/v1/charges") {
          const key = idempotencyKey(req);
          const b = await readJson(req);
          if (
            !isStr(b.orderId) ||
            !isStr(b.customerId) ||
            !isPosInt(b.amountPaise) ||
            typeof b.currency !== "string" ||
            !/^[A-Za-z]{3}$/.test(b.currency) ||
            !isStr(b.paymentToken)
          ) {
            throw new HttpError(400, "invalid charge request");
          }
          const out = createCharge(
            db,
            {
              orderId: b.orderId,
              customerId: b.customerId,
              amountPaise: b.amountPaise,
              currency: b.currency,
              paymentToken: b.paymentToken,
            },
            key,
          );
          if (out.kind === "conflict") return send(res, 409, { error: "idempotency_conflict" });
          if (out.kind === "created" && out.charge.status === "succeeded") {
            // H1: the charge is committed; the caller has not heard about it yet.
            await callBarrier("H1", { orderId: b.orderId, chargeId: out.charge.id });
          }
          if (delayMs > 0) await delay(delayMs);
          const status = out.charge.status === "declined" ? 402 : out.kind === "created" ? 201 : 200;
          return send(res, status, chargeJson(out.charge, out.kind === "replayed"));
        }

        if (method === "GET" && url.pathname === "/v1/charges") {
          const orderId = url.searchParams.get("orderId");
          const charges = listCharges(db, orderId === null ? {} : { orderRef: orderId });
          return send(res, 200, { charges: charges.map((c) => chargeJson(c, false)) });
        }

        const m = /^\/v1\/charges\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
        if (method === "GET" && m?.[1]) {
          const c = getCharge(db, m[1]);
          return c ? send(res, 200, chargeJson(c, false)) : send(res, 404, { error: "not_found" });
        }

        if (method === "POST" && url.pathname === "/v1/receipts") {
          const key = idempotencyKey(req);
          const b = await readJson(req);
          if (!isStr(b.orderId) || !isStr(b.recipient)) throw new HttpError(400, "invalid receipt request");
          const out = createReceipt(
            db,
            {
              orderId: b.orderId,
              recipient: b.recipient,
              chargeId: typeof b.chargeId === "string" ? b.chargeId : null,
              amountPaise: typeof b.amountPaise === "number" ? b.amountPaise : null,
              currency: typeof b.currency === "string" ? b.currency : null,
            },
            key,
          );
          if (out.kind === "conflict") return send(res, 409, { error: "idempotency_conflict" });
          return send(res, out.kind === "created" ? 201 : 200, receiptJson(out.receipt, out.kind === "replayed"));
        }

        return send(res, 404, { error: "not_found" });
      } catch (err) {
        if (err instanceof HttpError) return send(res, err.status, { error: err.message });
        console.error(err);
        return send(res, 500, { error: "internal_error" });
      }
    })();
  });

  const shutdown = (): void => {
    server.closeAllConnections();
    server.close(() => {
      db.close();
      process.exit(0);
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  server.listen(port, "127.0.0.1", () => {
    const addr = server.address();
    const actual = typeof addr === "object" && addr ? addr.port : port;
    console.log(JSON.stringify({ ready: true, port: actual, pid: process.pid }));
  });
}

main();
