// Regression: two independent equal-value orders (A and B: same customer, same 50000 paise) must each be charged,
// stored and receipted exactly once, even when the worker is stopped mid-job and the job is retried, or the same
// job is delivered twice at once. The orders must not be collapsed into one (they differ only by order id).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Hook } from "@encore/contracts";
import { ORDER_A, ORDER_B, runScenario } from "../harness.ts";

type Pattern = "single" | "duplicate-sequential" | "duplicate-concurrent";

async function assertExactlyOnce(hook: Hook, deliveryPattern: Pattern): Promise<void> {
  const result = await runScenario({ hook, deliveryPattern, orders: [ORDER_A, ORDER_B] });
  for (const id of [ORDER_A.orderId, ORDER_B.orderId]) {
    const c = result.perOrder[id];
    assert.ok(c, `order ${id}: no effect counts were observed`);
    const counts = JSON.stringify(c);
    assert.equal(c.charges, 1, `order ${id}: expected exactly 1 charge, got ${c.charges} (${counts})`);
    assert.equal(c.successfulCharges, 1, `order ${id}: expected exactly 1 successful charge, got ${c.successfulCharges} (${counts})`);
    assert.equal(c.orders, 1, `order ${id}: expected exactly 1 order row, got ${c.orders} (${counts})`);
    assert.equal(c.receipts, 1, `order ${id}: expected exactly 1 receipt, got ${c.receipts} (${counts})`);
  }
}

for (const hook of ["H1", "H2", "H3", "H4"] as const) {
  test(`${hook}: orders A and B are each charged, stored and receipted once after the worker stops and the job is retried`, async () => {
    await assertExactlyOnce(hook, "single");
  });
}

test("H1: orders A and B are each processed once when the same job is delivered twice concurrently", async () => {
  await assertExactlyOnce("H1", "duplicate-concurrent");
});
