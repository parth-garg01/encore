import type pg from "pg";
import { newId } from "./db.ts";

export interface OrderInputRow {
  orderId: string;
  customerId: string;
  amountPaise: number;
  currency: string;
  paymentToken: string;
  recipient: string;
}

export async function insertOrder(
  pool: pg.Pool,
  row: { orderId: string; customerId: string; amountPaise: number; currency: string; chargeId: string },
): Promise<string> {
  const id = newId("ord");
  await pool.query("INSERT INTO orders (id, order_id, customer_id, amount_paise, currency, charge_id) VALUES ($1, $2, $3, $4, $5, $6)", [
    id,
    row.orderId,
    row.customerId,
    row.amountPaise,
    row.currency,
    row.chargeId,
  ]);
  return id;
}

export async function loadOrderInput(pool: pg.Pool, orderId: string): Promise<OrderInputRow | null> {
  const res = await pool.query(
    `SELECT order_id, customer_id, amount_paise, currency, payment_token, recipient
     FROM order_inputs WHERE order_id = $1`,
    [orderId],
  );
  const r = res.rows[0] as
    | {
        order_id: string;
        customer_id: string;
        amount_paise: number;
        currency: string;
        payment_token: string;
        recipient: string;
      }
    | undefined;
  if (!r) return null;
  return {
    orderId: r.order_id,
    customerId: r.customer_id,
    amountPaise: r.amount_paise,
    currency: r.currency,
    paymentToken: r.payment_token,
    recipient: r.recipient,
  };
}
