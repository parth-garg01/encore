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
  // `orders.order_id` has no unique constraint (migrations are not editable here), so serialise per order with a
  // transaction-scoped advisory lock and insert only if no row exists yet. A retried or concurrent duplicate job
  // gets the existing row's id back instead of writing a second order.
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('checkout.orders'), hashtext($1))", [row.orderId]);
    const existing = await client.query("SELECT id FROM orders WHERE order_id = $1 ORDER BY created_at, id LIMIT 1", [row.orderId]);
    const found = existing.rows[0] as { id: string } | undefined;
    if (found) {
      await client.query("COMMIT");
      return found.id;
    }
    const id = newId("ord");
    await client.query(
      "INSERT INTO orders (id, order_id, customer_id, amount_paise, currency, charge_id) VALUES ($1, $2, $3, $4, $5, $6)",
      [id, row.orderId, row.customerId, row.amountPaise, row.currency, row.chargeId],
    );
    await client.query("COMMIT");
    return id;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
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
