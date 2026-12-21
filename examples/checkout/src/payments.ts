import { config } from "./config.ts";

export interface ChargeInput {
  orderId: string;
  customerId: string;
  amountPaise: number;
  currency: string;
  paymentToken: string;
}

export interface ChargeResult {
  chargeId: string;
  status: "succeeded" | "declined";
}

export async function chargeCard(input: ChargeInput): Promise<ChargeResult> {
  // No Idempotency-Key header: a retried job charges the card again.
  const res = await fetch(`${config().providerUrl}/v1/charges`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      orderId: input.orderId,
      customerId: input.customerId,
      amountPaise: input.amountPaise,
      currency: input.currency,
      paymentToken: input.paymentToken,
    }),
  });
  const text = await res.text();
  if (res.status === 201 || res.status === 200) {
    return { chargeId: (JSON.parse(text) as { id: string }).id, status: "succeeded" };
  }
  if (res.status === 402) {
    return { chargeId: (JSON.parse(text) as { id: string }).id, status: "declined" };
  }
  throw new Error(`Payment provider returned ${res.status}: ${text.slice(0, 200)}`);
}
