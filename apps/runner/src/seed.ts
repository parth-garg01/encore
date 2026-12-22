import type { OrderInput, ScoutDecision } from "@encore/contracts";

/** Deterministic PRNG (mulberry32). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const EXTRA_IDS = ["C", "E", "F"] as const;

/**
 * `inputs` plus the twin of its first accepted order when absent: an accepted order with another order ID and the same
 * customer, amount and currency.
 */
export function withTwinOrder(inputs: readonly OrderInput[]): OrderInput[] {
  const first = inputs.find((o) => o.paymentToken === "tok_ok");
  const present = inputs.some(
    (o) =>
      o.orderId !== first?.orderId &&
      o.paymentToken === "tok_ok" &&
      o.customerId === first?.customerId &&
      o.amountPaise === first.amountPaise &&
      o.currency === first.currency,
  );
  if (!first || present) return [...inputs];
  let orderId = "B";
  for (let n = 2; inputs.some((o) => o.orderId === orderId); n += 1) orderId = `B${n}`;
  return [...inputs, { ...first, orderId }];
}

/**
 * Synthetic orders for a Scout decision. `orderCount` counts the non-twin, non-declined orders.
 * A is the Rs 500 acceptance order, B is its twin (same customer and amount), D is declined.
 */
export function ordersFor(decision: ScoutDecision, seed: number): OrderInput[] {
  const rng = mulberry32(seed);
  const first: OrderInput = {
    orderId: "A",
    customerId: "cust_001",
    amountPaise: 50000,
    currency: "INR",
    paymentToken: "tok_ok",
    recipient: "cust_001@example.test",
  };
  const orders = decision.includeTwinOrder ? withTwinOrder([first]) : [first];
  for (let i = 0; i < Math.min(decision.orderCount - 1, EXTRA_IDS.length); i += 1) {
    const id = EXTRA_IDS[i] ?? "C";
    const customer = `cust_${String(i + 2).padStart(3, "0")}`;
    orders.push({
      orderId: id,
      customerId: customer,
      amountPaise: 10000 + Math.floor(rng() * 90000),
      currency: "INR",
      paymentToken: "tok_ok",
      recipient: `${customer}@example.test`,
    });
  }
  if (decision.includeDeclined) {
    orders.push({
      orderId: "D",
      customerId: "cust_009",
      amountPaise: 25000,
      currency: "INR",
      paymentToken: "tok_decline",
      recipient: "cust_009@example.test",
    });
  }
  return orders;
}
