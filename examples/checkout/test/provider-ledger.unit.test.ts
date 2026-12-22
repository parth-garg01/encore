import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCharge, createReceipt, listCharges, listReceipts, openLedger } from "../provider/ledger.ts";

const serverPath = path.resolve(import.meta.dirname, "../provider/server.ts");

let dir: string;
let ledgerPath: string;
let db: DatabaseSync;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "checkout-ledger-"));
  ledgerPath = path.join(dir, "ledger.sqlite");
  db = openLedger(ledgerPath);
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const base = { orderId: "o1", customerId: "cust_1", amountPaise: 50000, currency: "INR", paymentToken: "tok_ok" };

describe("charges", () => {
  it("without a key every call creates a new charge", () => {
    const a = createCharge(db, base, null);
    const b = createCharge(db, base, null);
    expect(a.kind).toBe("created");
    expect(b.kind).toBe("created");
    expect(a.charge.id).not.toBe(b.charge.id);
    expect(listCharges(db, { orderRef: "o1" })).toHaveLength(2);
  });

  it("same key and identical body is replayed", () => {
    const a = createCharge(db, base, "k1");
    const b = createCharge(db, base, "k1");
    expect(a.kind).toBe("created");
    expect(b.kind).toBe("replayed");
    expect(b.charge.id).toBe(a.charge.id);
    expect(listCharges(db)).toHaveLength(1);
  });

  it("same key and changed amount conflicts and leaves the stored charge unchanged", () => {
    const a = createCharge(db, base, "k1");
    const b = createCharge(db, { ...base, amountPaise: 99 }, "k1");
    expect(b.kind).toBe("conflict");
    const all = listCharges(db);
    expect(all).toHaveLength(1);
    expect(all[0]?.id).toBe(a.charge.id);
    expect(all[0]?.amountPaise).toBe(50000);
  });

  it("tok_decline produces a declined charge and no succeeded charge", () => {
    const a = createCharge(db, { ...base, paymentToken: "tok_decline" }, null);
    expect(a.charge.status).toBe("declined");
    expect(listCharges(db).filter((c) => c.status === "succeeded")).toHaveLength(0);
  });

  it("two connections interleaving the same key create exactly one row", () => {
    const db2 = new DatabaseSync(ledgerPath);
    db2.exec("PRAGMA busy_timeout = 5000");
    try {
      const outcomes = [];
      for (let i = 0; i < 50; i++) outcomes.push(createCharge(i % 2 === 0 ? db : db2, base, "same-key"));
      expect(outcomes.filter((o) => o.kind === "created")).toHaveLength(1);
      expect(new Set(outcomes.map((o) => o.charge.id)).size).toBe(1);
      expect(listCharges(db)).toHaveLength(1);
    } finally {
      db2.close();
    }
  });
});

describe("receipts", () => {
  const rec = { orderId: "o1", recipient: "a@example.test", chargeId: "ch_1", amountPaise: 50000, currency: "INR" };

  it("without a key every call creates a new receipt", () => {
    const a = createReceipt(db, rec, null);
    const b = createReceipt(db, rec, null);
    expect(a.receipt.id).not.toBe(b.receipt.id);
    expect(listReceipts(db)).toHaveLength(2);
  });

  it("same key and identical body is replayed", () => {
    const a = createReceipt(db, rec, "r1");
    const b = createReceipt(db, rec, "r1");
    expect(b.kind).toBe("replayed");
    expect(b.receipt.id).toBe(a.receipt.id);
    expect(listReceipts(db)).toHaveLength(1);
  });

  it("same key and different body conflicts", () => {
    createReceipt(db, rec, "r1");
    const b = createReceipt(db, { ...rec, recipient: "b@example.test" }, "r1");
    expect(b.kind).toBe("conflict");
    expect(listReceipts(db)).toHaveLength(1);
    expect(listReceipts(db)[0]?.recipient).toBe("a@example.test");
  });
});

async function startServer(env: Record<string, string>): Promise<{ child: ChildProcess; port: number }> {
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const port = await new Promise<number>((resolve, reject) => {
    let buf = "";
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`provider exited early with code ${code}`)));
    child.stdout?.on("data", (d: Buffer) => {
      buf += d.toString();
      const line = buf.split("\n").find((l) => l.includes('"ready"'));
      if (line) resolve((JSON.parse(line) as { port: number }).port);
    });
  });
  return { child, port };
}

describe("provider HTTP server", () => {
  it("concurrent requests with one Idempotency-Key create exactly one charge", async () => {
    const { child, port } = await startServer({ PROVIDER_PORT: "0", PROVIDER_LEDGER: ledgerPath });
    try {
      const responses = await Promise.all(
        Array.from({ length: 20 }, () =>
          fetch(`http://127.0.0.1:${port}/v1/charges`, {
            method: "POST",
            headers: { "content-type": "application/json", "idempotency-key": "key:http-1" },
            body: JSON.stringify(base),
          }).then(async (r) => ({ status: r.status, body: (await r.json()) as { id: string } })),
        ),
      );
      expect(new Set(responses.map((r) => r.body.id)).size).toBe(1);
      expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
      expect(responses.filter((r) => r.status === 200)).toHaveLength(19);
      expect(listCharges(db)).toHaveLength(1);
    } finally {
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      if (child.pid !== undefined) process.kill(child.pid);
      await exited;
    }
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  });
});
