// PROTECTED: mock payment provider ledger. Functional module over node:sqlite.
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export interface ChargeRequest {
  orderId: string;
  customerId: string;
  amountPaise: number;
  currency: string;
  paymentToken: string;
}

export interface Charge {
  seq: number;
  id: string;
  idempotencyKey: string | null;
  requestHash: string;
  orderRef: string | null;
  customerId: string;
  amountPaise: number;
  currency: string;
  status: "succeeded" | "declined";
  createdAt: string;
}

export interface ReceiptRequest {
  orderId: string;
  recipient: string;
  chargeId?: string | null;
  amountPaise?: number | null;
  currency?: string | null;
}

export interface Receipt {
  seq: number;
  id: string;
  idempotencyKey: string | null;
  requestHash: string;
  orderRef: string;
  recipient: string;
  chargeId: string | null;
  amountPaise: number | null;
  currency: string | null;
  createdAt: string;
}

export type Outcome<T> = { kind: "created" | "replayed" | "conflict"; row: T };
export type ChargeOutcome = { kind: "created" | "replayed" | "conflict"; charge: Charge };
export type ReceiptOutcome = { kind: "created" | "replayed" | "conflict"; receipt: Receipt };

export function openLedger(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS charges (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT UNIQUE NOT NULL,
      idempotency_key TEXT UNIQUE,
      request_hash TEXT NOT NULL,
      order_ref TEXT,
      customer_id TEXT NOT NULL,
      amount_paise INTEGER NOT NULL,
      currency TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('succeeded','declined')),
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS receipts (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT UNIQUE NOT NULL,
      idempotency_key TEXT UNIQUE,
      request_hash TEXT NOT NULL,
      order_ref TEXT NOT NULL,
      recipient TEXT NOT NULL,
      charge_id TEXT,
      amount_paise INTEGER,
      currency TEXT,
      created_at TEXT NOT NULL
    );
  `);
  return db;
}

/** JSON with sorted keys, so equal requests hash equally. */
function canonicalJson(value: Record<string, unknown>): string {
  const sorted: Record<string, unknown> = {};
  // Code-unit order, not the order of a locale: the request hash depends on it.
  for (const k of Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) sorted[k] = value[k];
  return JSON.stringify(sorted);
}

function sha256(s: string): string {
  return crypto.createHash("sha256").update(s).digest("hex");
}

function hex16(): string {
  return crypto.randomBytes(8).toString("hex");
}

type Row = Record<string, unknown>;

function toCharge(r: Row): Charge {
  return {
    seq: Number(r.seq),
    id: String(r.id),
    idempotencyKey: (r.idempotency_key as string | null) ?? null,
    requestHash: String(r.request_hash),
    orderRef: (r.order_ref as string | null) ?? null,
    customerId: String(r.customer_id),
    amountPaise: Number(r.amount_paise),
    currency: String(r.currency),
    status: r.status as Charge["status"],
    createdAt: String(r.created_at),
  };
}

function toReceipt(r: Row): Receipt {
  return {
    seq: Number(r.seq),
    id: String(r.id),
    idempotencyKey: (r.idempotency_key as string | null) ?? null,
    requestHash: String(r.request_hash),
    orderRef: String(r.order_ref),
    recipient: String(r.recipient),
    chargeId: (r.charge_id as string | null) ?? null,
    amountPaise: r.amount_paise === null || r.amount_paise === undefined ? null : Number(r.amount_paise),
    currency: (r.currency as string | null) ?? null,
    createdAt: String(r.created_at),
  };
}

/** Run `fn` inside BEGIN IMMEDIATE so a keyed lookup+insert is atomic across connections/processes. */
function immediate<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // already rolled back
    }
    throw err;
  }
}

export function createCharge(db: DatabaseSync, req: ChargeRequest, key: string | null): ChargeOutcome {
  const hash = sha256(
    canonicalJson({
      orderId: req.orderId,
      customerId: req.customerId,
      amountPaise: req.amountPaise,
      currency: req.currency,
      paymentToken: req.paymentToken,
    }),
  );
  const status = req.paymentToken === "tok_decline" ? "declined" : "succeeded";
  return immediate(db, () => {
    if (key !== null) {
      const existing = db.prepare("SELECT * FROM charges WHERE idempotency_key = ?").get(key) as Row | undefined;
      if (existing) {
        const charge = toCharge(existing);
        return { kind: charge.requestHash === hash ? "replayed" : "conflict", charge } as ChargeOutcome;
      }
    }
    const id = `ch_${hex16()}`;
    db.prepare(
      `INSERT INTO charges (id, idempotency_key, request_hash, order_ref, customer_id, amount_paise, currency, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, key, hash, req.orderId, req.customerId, req.amountPaise, req.currency, status, new Date().toISOString());
    const row = db.prepare("SELECT * FROM charges WHERE id = ?").get(id) as Row;
    return { kind: "created", charge: toCharge(row) } as ChargeOutcome;
  });
}

export function createReceipt(db: DatabaseSync, req: ReceiptRequest, key: string | null): ReceiptOutcome {
  const hash = sha256(
    canonicalJson({
      orderId: req.orderId,
      recipient: req.recipient,
      chargeId: req.chargeId ?? null,
      amountPaise: req.amountPaise ?? null,
      currency: req.currency ?? null,
    }),
  );
  return immediate(db, () => {
    if (key !== null) {
      const existing = db.prepare("SELECT * FROM receipts WHERE idempotency_key = ?").get(key) as Row | undefined;
      if (existing) {
        const receipt = toReceipt(existing);
        return { kind: receipt.requestHash === hash ? "replayed" : "conflict", receipt } as ReceiptOutcome;
      }
    }
    const id = `rcpt_${hex16()}`;
    db.prepare(
      `INSERT INTO receipts (id, idempotency_key, request_hash, order_ref, recipient, charge_id, amount_paise, currency, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      key,
      hash,
      req.orderId,
      req.recipient,
      req.chargeId ?? null,
      req.amountPaise ?? null,
      req.currency ?? null,
      new Date().toISOString(),
    );
    const row = db.prepare("SELECT * FROM receipts WHERE id = ?").get(id) as Row;
    return { kind: "created", receipt: toReceipt(row) } as ReceiptOutcome;
  });
}

export function listCharges(db: DatabaseSync, opts: { orderRef?: string } = {}): Charge[] {
  const rows =
    opts.orderRef === undefined
      ? db.prepare("SELECT * FROM charges ORDER BY seq").all()
      : db.prepare("SELECT * FROM charges WHERE order_ref = ? ORDER BY seq").all(opts.orderRef);
  return (rows as Row[]).map(toCharge);
}

export function getCharge(db: DatabaseSync, id: string): Charge | null {
  const row = db.prepare("SELECT * FROM charges WHERE id = ?").get(id) as Row | undefined;
  return row ? toCharge(row) : null;
}

export function listReceipts(db: DatabaseSync): Receipt[] {
  return (db.prepare("SELECT * FROM receipts ORDER BY seq").all() as Row[]).map(toReceipt);
}
