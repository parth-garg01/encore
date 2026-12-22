// Pattern example for a repair's regression test.
// On the uncorrected baseline this FAILS by assertion (order A is charged twice): that is the intended business
// failure a repair must turn green. It lives outside test/regression, so it is not counted as a repair.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runScenario } from "../harness.ts";

test("H2: an interrupted order is charged, stored and receipted exactly once", async () => {
  const result = await runScenario({ hook: "H2" });
  for (const id of ["A", "B"]) {
    const c = result.perOrder[id];
    assert.ok(c, `order ${id}: no effect counts were observed`);
    const counts = JSON.stringify(c);
    assert.equal(c.successfulCharges, 1, `order ${id}: expected exactly 1 successful charge, got ${c.successfulCharges} (${counts})`);
    assert.equal(c.orders, 1, `order ${id}: expected exactly 1 order row, got ${c.orders} (${counts})`);
    assert.equal(c.receipts, 1, `order ${id}: expected exactly 1 receipt, got ${c.receipts} (${counts})`);
  }
});
