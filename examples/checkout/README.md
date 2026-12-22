# Checkout example target

A deliberately small, educational checkout worker. Encore runs it, interrupts it and reports what breaks.

## The sequence

The worker handles one BullMQ job per order: **charge → order → receipt → complete**.

1. Record a `job_attempts` row, load the immutable input from `order_inputs`.
2. Charge the card at the provider (`src/payments.ts`).
3. Insert a row in `orders` (`src/orders.ts`).
4. Send a receipt (`src/receipts.ts`).
5. Mark the attempt `completed`; BullMQ completes the job.

## The intentional defect

The worker has no idempotency. The charge and receipt requests carry no `Idempotency-Key`, `orders.order_id`
has no unique constraint, and the worker never checks whether the order was already processed. If the worker
process is killed between steps, BullMQ redelivers the job and the charge, order and receipt are duplicated.
This is the retry-safety bug Encore is meant to find. Do not fix it in the baseline.

The charge request carries `orderId` so the provider ledger can attribute charges to orders.

## Hooks

`src/lab-hooks.ts` is a test-only barrier client. When `ENCORE_BARRIER_URL` is unset it does nothing. When set,
it posts to `${ENCORE_BARRIER_URL}/barrier` and waits until the harness releases it (the harness may kill the
process meanwhile).

| Hook | Where                                                                     |
| ---- | ------------------------------------------------------------------------- |
| H0   | worker: after the input is loaded, before the charge                      |
| H1   | provider: after the charge row is committed, before the response is sent  |
| H2   | worker: after the charge succeeded, before the order insert               |
| H3   | worker: after the order insert, before the receipt                        |
| H4   | worker: after the receipt, before the attempt is marked completed         |

## Environment

| Variable                            | Used by          | Notes                                          |
| ----------------------------------- | ---------------- | ---------------------------------------------- |
| `DATABASE_URL`                      | worker, api      | required, Postgres                             |
| `REDIS_URL`                         | worker, api      | required                                       |
| `PROVIDER_URL`                      | worker, api      | required                                       |
| `RECEIPT_URL`                       | worker           | defaults to `PROVIDER_URL`                     |
| `QUEUE_PREFIX`, `QUEUE_NAME`        | worker, api      | default `checkout`                             |
| `WORKER_CONCURRENCY`                | worker           | default 1                                      |
| `API_PORT`                          | api              | default 0 (any free port), loopback only       |
| `ENCORE_BARRIER_URL`                | all              | optional, enables hooks                        |
| `PROVIDER_PORT`, `PROVIDER_LEDGER`  | provider         | ledger path required; port default 0           |
| `PROVIDER_DELAY_MS`                 | provider         | fixed delay before answering `POST /v1/charges` |

Processes: `node src/worker.ts`, `node src/api.ts`, `node provider/server.ts`. Each prints one JSON ready line.
Apply `migrations/*.sql` with `applyMigrations` from `src/db.ts`.

## BullMQ bounds (`src/config.ts`)

- `JOB_ATTEMPTS = 3` tries per job, `JOB_BACKOFF` fixed 300 ms between retries after a thrown error.
- `LOCK_DURATION_MS = 2000`: a killed worker's job lock expires after this long.
- `STALLED_INTERVAL_MS = 1000`: how often a worker checks for expired locks.
- `MAX_STALLED_COUNT = 2`: a job that stalls more than twice is failed.

A killed job is therefore redelivered after roughly `LOCK_DURATION_MS + STALLED_INTERVAL_MS` (about 3 s) once a
worker is running again.

## The provider

`provider/` is a separate mock payment service and receipt sink with its own SQLite ledger. Without an
`Idempotency-Key` every request creates a new row. With a key: same key and same body replays the original
(HTTP 200), same key and a different body is a conflict (HTTP 409), otherwise a new row is created (HTTP 201).
The lookup and insert are atomic. `tok_decline` yields a declined charge (HTTP 402).
`GET /v1/charges?orderId=X` lists charges for an order, which lets a repaired worker reconcile an uncertain outcome.

## Editable and protected paths

Editable by repairs: `src/worker.ts`, `src/payments.ts`, `src/orders.ts`, `src/receipts.ts`, `migrations`,
`test/regression`. Protected: `src/lab-hooks.ts`, `provider`, `test/harness.ts`, `encore.manifest.json`.
