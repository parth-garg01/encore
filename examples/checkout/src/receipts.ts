import { config } from "./config.ts";

export async function deliverReceipt(r: {
  orderId: string;
  recipient: string;
  chargeId: string;
  amountPaise: number;
  currency: string;
}): Promise<string> {
  // No Idempotency-Key header: a retried job sends the receipt again.
  const res = await fetch(`${config().receiptUrl}/v1/receipts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(r),
  });
  const text = await res.text();
  if (res.status !== 201 && res.status !== 200) {
    throw new Error(`Receipt service returned ${res.status}: ${text.slice(0, 200)}`);
  }
  return (JSON.parse(text) as { id: string }).id;
}
