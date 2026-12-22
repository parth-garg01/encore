import type pg from "pg";
import { describe, expect, it } from "vitest";
import { submitOrder } from "../src/api.ts";

const original = {
  orderId: "ord-1",
  customerId: "cust_1",
  amountPaise: 50000,
  currency: "INR",
  paymentToken: "tok_ok",
  recipient: "buyer@example.test",
};

/** Test double for the one stored order: every insert loses to the primary key, and every write is recorded. */
function setup() {
  const writes: string[] = [];
  const jobs: unknown[] = [];
  const query = async (sql: string) => {
    if (/^\s*SELECT/.test(sql)) {
      const row = {
        order_id: original.orderId,
        customer_id: original.customerId,
        amount_paise: original.amountPaise,
        currency: original.currency,
        payment_token: original.paymentToken,
        recipient: original.recipient,
      };
      return { rows: [row], rowCount: 1 };
    }
    if (!/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql)) writes.push(sql);
    return { rows: [], rowCount: 0 };
  };
  const pool = { query, connect: async () => ({ query, release: () => undefined }) } as unknown as pg.Pool;
  const queue = { add: async (...args: unknown[]) => jobs.push(args) };
  return { deps: { pool, queue }, writes, jobs };
}

describe("T07: an order ID used again with different input", () => {
  it.each([
    ["currency", { currency: "USD" }],
    ["amountPaise", { amountPaise: 70000 }],
  ])("a different %s is an explicit conflict, and nothing is stored or enqueued", async (field, change) => {
    const { deps, writes, jobs } = setup();
    const result = await submitOrder(deps, { ...original, ...change });
    expect(result).toEqual({ status: "conflict", orderId: "ord-1", reason: `Order id already used with different ${field}` });
    expect(writes).toHaveLength(1);
    expect(writes[0]).toContain("ON CONFLICT (order_id) DO NOTHING");
    expect(jobs).toEqual([]);
  });

  it("the same input again is a repeat, not a conflict", async () => {
    const { deps, jobs } = setup();
    expect(await submitOrder(deps, original)).toEqual({ status: "exists", orderId: "ord-1" });
    expect(jobs).toEqual([]);
  });
});
