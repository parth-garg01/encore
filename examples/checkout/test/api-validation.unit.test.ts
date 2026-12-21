import { describe, expect, it } from "vitest";
import { validateOrderInput } from "../src/api.ts";

const valid = {
  orderId: "ord-1",
  customerId: "cust_1",
  amountPaise: 50000,
  currency: "INR",
  recipient: "buyer@example.test",
};

describe("validateOrderInput", () => {
  it("accepts a valid order and defaults the token", () => {
    const r = validateOrderInput(valid);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.paymentToken).toBe("tok_ok");
  });

  it.each([
    ["zero amount", { ...valid, amountPaise: 0 }],
    ["negative amount", { ...valid, amountPaise: -1 }],
    ["fractional amount", { ...valid, amountPaise: 1.5 }],
    ["amount too large", { ...valid, amountPaise: 10_000_001 }],
    ["missing currency", { ...valid, currency: undefined }],
    ["lower-case currency", { ...valid, currency: "inr" }],
    ["bad recipient domain", { ...valid, recipient: "a@example.com" }],
    ["bad customer id", { ...valid, customerId: "1" }],
    ["unknown token", { ...valid, paymentToken: "tok_other" }],
    ["not an object", "nope"],
  ])("rejects %s", (_name, raw) => {
    const r = validateOrderInput(raw);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues.length).toBeGreaterThan(0);
  });
});
