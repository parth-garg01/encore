# ops

Setup and checks for the lab's backing services.

## Why there is no Docker

Docker is not installed on the build machine, and Docker Desktop needs admin rights to install. The lab therefore runs its services as plain child processes that it starts and stops itself. Nothing here installs anything system-wide or uses sudo.

## How the lab boots its services

All ports are on loopback (`127.0.0.1`). `ENCORE_PORT_BASE` is set per worktree (see `docs/architecture.md`).

- **PostgreSQL 17**: a private cluster created with `initdb` and started with `pg_ctl` under `.encore/lab/<labset>/pg`, on `ENCORE_PORT_BASE+0`. Unix sockets are off; clients connect over TCP. The binaries come from `ENCORE_PG_BIN` or `PATH`. The user's own Postgres on port 5432 is never touched.
- **Redis 8.12.2**: the `redis-server` binary named by `ENCORE_REDIS_BIN`, on `ENCORE_PORT_BASE+1`. If the variable is unset, the lab looks for `.encore/cache/redis-binaries/8.12.2/redis-server` in the worktree, then in the main checkout. As a last resort `node ops/bootstrap.ts --build-redis` builds it from source through `redis-memory-server`, which is slow, and puts it in the `.encore/cache` of the checkout you run it from.
- **Providers, APIs and barrier control servers**: Node child processes on OS-assigned loopback ports.
- **Per-case isolation**: one database `lab_*` per case in the private Postgres, and one BullMQ prefix per case in Redis.
- **CI**: when `ENCORE_CI_PG_URL` and `ENCORE_CI_REDIS_URL` are set, the lab uses those servers and starts nothing. It never stops them.

## Checking prerequisites

```
node ops/bootstrap.ts [--build-redis] [--json]
```

It prints whether Postgres and Redis were found, their versions and, when something is missing, what to do about it. The exit code is 1 if any prerequisite is missing. `--json` prints the same result as JSON. `--build-redis` allows the slow source build.

## Cleanup

The lab stops only what it started and can prove is its own. Child processes carry `--encore-lab=<labId>` and `--encore-role=<role>` on their command line and are recorded in a registry directory. Before any kill, the lab checks the live command line for those labels, so a reused PID is never killed by mistake. After a crash of the parent, leftovers are found through the registry and killed the same way. Postgres is stopped with `pg_ctl`, Redis with `SHUTDOWN NOSAVE`, and only when the lab owns them. Logs, ledgers and other evidence stay on disk.
