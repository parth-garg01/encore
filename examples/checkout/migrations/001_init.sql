-- App-owned schema for the checkout example. Idempotent.
-- order_inputs is the immutable accepted input; orders is the effect written by the worker.

CREATE TABLE IF NOT EXISTS order_inputs (
  order_id text PRIMARY KEY,
  customer_id text NOT NULL,
  amount_paise integer NOT NULL CHECK (amount_paise > 0),
  currency text NOT NULL,
  payment_token text NOT NULL,
  recipient text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS queue_messages (
  message_id text PRIMARY KEY,
  order_id text NOT NULL REFERENCES order_inputs (order_id),
  job_id text NOT NULL,
  enqueued_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS job_attempts (
  id text PRIMARY KEY,
  order_id text NOT NULL,
  job_id text NOT NULL,
  message_id text,
  attempt integer NOT NULL,
  worker_pid integer NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  -- NULL while running; 'completed' | 'declined' | 'error'
  outcome text
);

-- Deliberately NO unique constraint or index on order_id: the baseline worker
-- can write the same logical order twice.
CREATE TABLE IF NOT EXISTS orders (
  id text PRIMARY KEY,
  order_id text NOT NULL,
  customer_id text NOT NULL,
  amount_paise integer NOT NULL,
  currency text NOT NULL,
  charge_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
