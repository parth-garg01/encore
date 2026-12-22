# Handoff · Agent B · Reliability

- Worktree: `/Users/parthgarg/Documents/projects/encore/.claude/worktrees/agent-a71b9c616df5a10ec`
- Branch: `build/lab` (from foundation `351cf3fbdc91c4b9d5aefa42f32ad70475bc05a4`)
- Port base: `ENCORE_PORT_BASE=16000`
- Started: 2026-12-21 12:40 UTC (18:10 IST)

Paused 18:19–20:50 IST by the shared Claude usage limit (Tirion session lab-core ended with `quota exhausted; resets 20:30`).

## Tirion sessions

| Label | Session | Exit | Duration | Notes |
|---|---|---|---|---|
| checkout-target | sess_22e636f0a123d423 | 1 permission_fail | 138 s | wrote all files; a compound shell check (`&`, `$(...)`, `node -e`) was denied under fail-on-ask |
| checkout-target-fu1 (resume) | sess_22e636f0a123d423 | 0 success | 34 s | ran checks one by one, added manifest test, fixed a lint error |
| lab-core | sess_3031971f79018ba6 | 1 failure (quota exhausted) | 143 s | sources and both test files were written before the limit; I reviewed them, ran them (55 pass) and fixed one lint error myself (`import()` type → `import type { Stats }`) |
| lab-services (1st) | sess_09b6f54b2d74d1c2 | 1 permission_fail | 7 s | brief asked it to read `.env.example`, which Tirion treats as a secret path; no files written. Brief fixed and rerun |
| lab-services (2nd) | sess_d09ddcccba970504 | 1 permission_fail | 212 s | wrote all files; then running the real-service integration test needed to leave Tirion's sandbox and was denied. I ran the tests myself (18 pass) and fixed 2 lint errors (`cause`) and 1 type error (CJS interop for RedisBinary) |
| lab-engine | sess_ce656aa3da0dc1ed | 1 failure (quota exhausted, resets 01:50 IST) | 394 s | wrote events.ts, barrier.ts, evidence.ts and the first half of case-runner.ts (up to the hold handler). I wrote the rest of case-runner.ts, lab.ts, cli.ts, index exports and every engine test myself |
| harness | sess_bb1fab09b29c9f0b | 1 failure (provider stream failed) | 301 s | wrote scenario.ts, regression.ts, harness.ts, the example test and both regression tests |
| harness-fu1 (resume) | sess_bb1fab09b29c9f0b | 0 success | 30 s | finished process-group kill on timeout; unit checks green |

Tirion cannot start Postgres/Redis inside its sandbox (the command is denied under fail-on-ask), so every smoke/integration test was run by me.

## Features

### 1. Example checkout target — `90a9777` feat(checkout)
- Written by Tirion (checkout-target, checkout-target-fu1). I reviewed the diff: the worker has no idempotency key, orders has no unique constraint, provider keyed semantics are atomic (BEGIN IMMEDIATE + UNIQUE index), H1 fires in the provider after commit.
- `npx vitest run examples/checkout/test` → 3 files, 22 tests passed. typecheck, eslint and prettier clean.

### 2. Manifest resolution and invariant checker — `740e386` feat(lab)
- Written by Tirion (lab-core); one lint fix by me.
- `npx vitest run packages/lab/test` → 2 files, 55 tests passed (T20 symlink escape, unknown hook, URL, unknown key, unsupported adapter, pinned SHA; acceptance story, equal-value twin orders, customer+amount dedup outcome fails B, declined, conflicting reuse, job states, verdict precedence).

### 3. Services and managed processes — `73141db` feat(lab)
- Written by Tirion (lab-services 2nd); lint/type fixes by me (listed above).
- `npx vitest run packages/lab/test` → 4 files, 73 tests passed, including the real-service `services.integration.test.ts` (private initdb cluster, Redis 8.12.2, verified SIGKILL, env not leaked, registry reaping). `node ops/bootstrap.ts` reports Postgres 17.11 and Redis 8.12.2 ready.

### 4. Case engine, LabAdapter and clean replay CLI — `99dd178` feat(lab)
- Tirion (lab-engine) wrote events.ts, barrier.ts, evidence.ts and the first half of case-runner.ts before its quota ran out. I wrote the rest of case-runner.ts (datasets, migrations, process start, submissions per delivery pattern, settle loop, evidence, verdict, artifacts, Observation), lab.ts, cli.ts and the smoke test.
- First independent task, done: `npx vitest run --project smoke` → "detects expected baseline duplicate charge at H2" passes. Real observed result: order A 2 successful charges / 1 order / 1 receipt, order B 1/1/1, verdict fail (`one-charge-per-order`, `no-orphan-effects`), the control of the same case passes 1/1/1.
- Clean replay: `ENCORE_PORT_BASE=16000 node packages/lab/src/cli.ts replay --case <case.json> --source examples/checkout` re-ran the case on fresh services, printed A 2/1/1, B 1/1/1, exit 1, no leaked processes.

### 5. T02, T03 (H0–H4) and repeatability — `f4cf0eb` test(lab)
- Written by me. Real baseline outcomes for order A (successful charges/orders/receipts): H0 1/1/1 (pass), H1 2/1/1, H2 2/1/1, H3 2/2/1, H4 2/2/2; order B 1/1/1 every time. Each hook reached, kill confirmed, restarted worker has a new pid, artifact digests match files on disk. Two fresh datasets with the same seed and hook give identical counts.

### 6. T04–T12 — `66de750` test(lab)
- Written by me. T04 H1 second charge; T05 sequential and concurrent duplicate messages (2 jobs, ≥2 attempts, baseline multiplies effects → fail); T06 twin orders pass, and a customer+amount dedup patch (scratch fixture, `fixture: true`) fails with B 0/0/0; T07 conflict 409, stored input unchanged; T08 declined D 0/0/0 and invalid amounts → 400 not persisted; T09 two stops → A 3 charges, jobs completed; three stops → job ends stalled/failed, no infinite retry; T10 Redis pause still passes, Redis or Postgres lost mid-case → inconclusive with evidence; T11 two concurrent cases with identical IDs → separate ledgers, no shared rows, no cross-case events; T12 unreached hook → inconclusive, broken worker → blocked.
- Fix in the same commit: a support process dying mid-case is now an outage → inconclusive (was blocked).

### 7. Regression harness and runRegressionTest — `5f06f18` feat(lab)
- Written by Tirion (harness, harness-fu1), reviewed and integration-tested by me. `node --test test/examples/h2-duplicate-charge.test.ts` on the baseline fails by assertion: "order A: expected exactly 1 successful charge, got 2". runRegressionTest classifies it as `assertion`.

### 8. Barrier unit tests — `67aa262` test(lab) (me)

## Final test results (22 Dec, 10:25 IST)
- `npx vitest run --project unit` → 9 files, 125 tests passed.
- `npx vitest run --project smoke` → 1 file, 1 test passed.
- `npx vitest run --project integration` → 4 files, 36 tests passed (about 2 minutes, real Postgres 17.11, Redis 8.12.2, provider, API and worker processes).
- `npm run typecheck`, `npx eslint packages/lab examples/checkout ops`, prettier: clean. After the suites, `ps` shows no process with `--encore-run=`, and no lab redis/postgres.

## Exported API for the coordinator (`@encore/lab`)
- `createCheckoutLab(opts?: CheckoutLabOptions): CheckoutLab` (a `LabAdapter` plus `services()` and `labRoot`). Options: `repoRoot`, `labRoot`, `portBase` (default `ENCORE_PORT_BASE` or 14000), `env`, `onEvent(e: LabEvent)`, `faults` (tests only), `keepDatabases`, `caseTimeoutMs`, `redisBin`.
  - `up({ runId, manifest })` → `{ services: { postgres, redis, postgresVersion, redisVersion } }`. Idempotent.
  - `runCase({ runId, caseRecord, kind, sourceDir, artifactDir, signal? })` → `Observation`. Never throws for case problems. `kind: "control"` ignores the hook. Writes `case.json`, `observation-<kind>-<attempt>.json`, `rows.json`, `replay.txt`, `exec/<kind>-<attempt>/{rows.json,events.jsonl,dataset.json,provider-ledger.sqlite}`, `logs/<kind>-<attempt>-<role>-<n>.log`. A rerun of the same kind and attempt renames the old exec dir to `.superseded-<utc>`.
  - `down({ runId })` → `{ removed }`. Reaps processes labelled with the run, drops leftover case databases and stops the services when no other run owns them. It never touches `runs/`.
- `resolveManifest(path, { allowedRoots?, gitBin? }): Promise<TargetManifestResolved>`
- `checkInvariants(x: InvariantInputs): InvariantReport`, `decideVerdict(...)`, `expectedCounts(inputs)`
- `runRegressionTest(sourceDir, relPath, { timeoutMs?, env? }): Promise<{ passed, failureKind: "assertion"|"compile"|"timeout"|"other"|null, output, exitCode, durationMs }>`
- `runCheckoutScenario(opts)`. Repairs use it through `examples/checkout/test/harness.ts` (`runScenario`, `ORDER_A`, `ORDER_B`, `TARGET_DIR`).
- `checkPrerequisites()`, `findRedisBinary()`, `findPgBin()` (for `doctor`). CLI: `node packages/lab/src/cli.ts replay --case … --source …` (exit 0 pass, 1 fail, 2 inconclusive, 3 blocked, 64 usage).

## Open risks
- `sourceDir` must be the target root (the directory with `encore.manifest.json`, e.g. `<worktree>/examples/checkout`), not the repo root. Imports of bullmq/pg/@encore/lab resolve through parent `node_modules`. A candidate worktree must therefore sit inside a checkout that has `node_modules`, such as `.encore/sandboxes/...` under the repo.
- `examples/checkout/test/harness.ts` imports `@encore/lab` and the example imports `zod`. Neither is declared in `examples/checkout/package.json` because the lockfile is lead-owned. Both resolve through the workspace symlinks today.
- The provider and hooks are spawned from `sourceDir`, so their protection depends on C's diff policy rejecting edits to `provider/`, `src/lab-hooks.ts` and `test/harness.ts`.
- The CLI replays under the original runId. If that run is still active in the same lab, the CLI leaves its ownership alone. If not, the CLI calls `down` for it at the end.
- The worker hooks live in editable files (`src/worker.ts`). A candidate that removes them makes its cases inconclusive (hook never reached), so it can never verify. That is intended.
- Worker concurrency is 1, or 2 for `duplicate-concurrent`. This keeps interrupted cases deterministic.

## Interface requests for the lead
- Please declare `"@encore/lab": "0.1.0"` and `"zod"` in `examples/checkout/package.json` (and update the lockfile), so the harness import is explicit.
- The architecture lists `cases/<caseId>/provider-ledger.sqlite`. The lab writes one ledger per execution under `exec/<kind>-<attempt>/`, because control, exercise and replay each need their own ledger. Please note this in docs/architecture.md.

Ended: 2026-12-22 04:56 UTC (10:26 IST).
