import { createHash } from "node:crypto";
import { config } from "./config.ts";

export async function deliverReceipt(r: {
  orderId: string;
  recipient: string;
  chargeId: string;
  amountPaise: number;
  currency: string;
}): Promise<string> {
  // Stable per order: a retried or duplicate job replays the original receipt instead of sending another.
  const key = `receipt:${createHash("sha256").update(r.orderId).digest("hex")}`;
  const res = await fetch(`${config().receiptUrl}/v1/receipts`, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify(r),
  });
  const text = await res.text();
  if (res.status !== 201 && res.status !== 200) {
    throw new Error(`Receipt service returned ${res.status}: ${text.slice(0, 200)}`);
  }
  return (JSON.parse(text) as { id: string }).id;
}
