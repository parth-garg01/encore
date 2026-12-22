// PROTECTED: repairs must not edit this file (see protectedPaths in encore.manifest.json).
// Shared harness for `node --test test/regression/*.test.ts`. It runs the real checkout scenario against the
// target tree this file lives in. It uses ENCORE_TEST_PG_URL / ENCORE_TEST_REDIS_URL when set, else starts private services.
import { resolve } from "node:path";
import { runCheckoutScenario } from "@encore/lab";
import type { ScenarioOptions } from "@encore/lab";
import type { OrderInput } from "@encore/contracts";

/** The target tree this harness lives in (the baseline or a candidate worktree). */
export const TARGET_DIR: string = resolve(import.meta.dirname, "..");

/** The two genuine equal-value orders: same customer, same amount, different order ids. */
export const ORDER_A: OrderInput = {
  orderId: "A",
  customerId: "cust_001",
  amountPaise: 50000,
  currency: "INR",
  paymentToken: "tok_ok",
  recipient: "cust_001@example.test",
};
export const ORDER_B: OrderInput = { ...ORDER_A, orderId: "B" };

export async function runScenario(o: Omit<ScenarioOptions, "sourceDir"> = {}): ReturnType<typeof runCheckoutScenario> {
  return runCheckoutScenario({ ...o, sourceDir: TARGET_DIR });
}
