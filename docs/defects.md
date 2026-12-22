# Defect register

Severity: P0 unintended external effect, data loss, exposed secret or false verification · P1 broken core flow, repeated completed work, uncontrolled retries or inaccurate report · P2 limited edge failure · P3 cosmetic.

| ID | Sev | Found in | Seed | Steps | Expected | Actual | Evidence | Owner | Status | Fix SHA | Retest |
|---|---|---|---|---|---|---|---|---|---|---|---|
| D-001 | P0 | 5a2606d (CI run 50976791297) | n/a | Run `npm run test:coverage` in CI, where `ENCORE_CI_REDIS_URL`/`ENCORE_CI_PG_URL` point at shared service containers | The T10 outage test stops only Redis/Postgres instances owned by its own lab | The outage lab inherited the CI URLs, so the test sent `SHUTDOWN NOSAVE` to the **shared** CI Redis. Every later case then failed with `services unavailable: Connection is closed`, and `pg_ctl stop` had no private cluster to stop. This is an unintended effect on a service the lab does not own | CI log of run 50976791297, `packages/lab/test/lab-cases.integration.test.ts:254-286` | lead (fix via Tirion) | open | | |
| D-002 | P2 | 5a2606d (CI run 50976791297) | n/a | Same CI run | Lab service tests boot a private Postgres cluster and Redis on the runner | The runner has no `initdb` on PATH and no Redis 8.12.2 binary, so "starts a fresh cluster" and "redis starts" fail | Same CI log | lead (CI config) | open | | |
