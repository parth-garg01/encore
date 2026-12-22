# Handoff: Agent A · Runtime

- Worktree: `/Users/parthgarg/Documents/projects/encore/.claude/worktrees/agent-a95255078e4315ec8`
- Branch: `build/runtime` (from foundation `351cf3fbdc91c4b9d5aefa42f32ad70475bc05a4`)
- Port base: `ENCORE_PORT_BASE=15000`
- Started: 2026-12-21 12:40 UTC (18:10 IST). Paused by the Claude usage limit 21 Dec 12:50 UTC to 15:20 UTC, and again overnight until 22 Dec 04:43 UTC.
- Ended: 2026-12-22 06:10 UTC (11:40 IST)

## Features

### 1. packages/state (commit a41a6e1)
`openRunStore(runDir)`: node:sqlite WAL store with runs, cases (contract state machine), observations (idempotent by op key), findings (deduplicated by fingerprint), candidates (repair state machine), events (monotonic seq, events.jsonl rebuilt or caught up on open), effect journal (begin, recordRef, complete with digest, pause), single-owner lease (heartbeat, expiry, dead-pid takeover, generation check on every write), checkpoints (atomic gen file plus committed row, 2 generations kept per workflow, digest fallback, fingerprint mismatch refused), workflows registry, counters with persisted `tryConsume` budget, capabilities, `snapshot()`.
- Tests: `npx vitest run packages/state`: 33 passed (5 files). typecheck, eslint, prettier clean.
- Tirion: `sess_a3921691a348f5e2` (label state, 310 s, failure: quota exhausted mid-task; resumed as state-r1, 75 s, success). Tirion edited one events test so it reopens the store before checking catch-up; I reviewed it and the change matches the spec (catch-up runs on open).

### 2. packages/agents (commit 7e04605)
`createEncoreOmega`, Scout, Examiner and Maintainer agents with distinct instructions, tool-free model agents plus per-role workflow tool lists, the claude-code provider (fixed argv, credentials env stripped, stdin prompt, timeout), API providers through `createProviderFromModel`, the deterministic policy provider, the guarded provider (budget, timeout, strict schema validation, one retry, explicit policy fallback), `readApprovedSource`, `checkModelCapability`.
- Tests: `npx vitest run packages/agents`: 62 passed, 1 skipped (the opt-in real-model smoke). `ENCORE_SMOKE_REAL_MODEL=1 npx vitest run --project smoke packages/agents`: 1 passed (one real claude-code call through Omega for Scout, 12.5 s).
- Tirion: `sess_7e8d8e5d90b3b5f9` (label agents, 251 s, failure: quota exhausted; resumed as agents-r1, 90 s, success).

### 3. Runner groundwork (commit 69aa1c2)
Config and profiles, paths and run-ID resolution, lazy optional loading of `@encore/lab`, `@encore/repair` and `@encore/report`, `runJournaled` (reuse completed ops, reconcile in-flight ones, pause unreconcilable ones), local manifest resolution, deterministic seeded orders, late-bound model budget hooks, and the fixture lab, repair, gate and report (all marked FIXTURE, runs that use them are non-qualifying).
- Tirion: `sess_cf598c39596bf82f` (label coordinator, 524 s, failure: quota exhausted). I reviewed and committed the finished modules; one eslint fix by me (empty interface to type alias).

### 4. Coordinator (commit 0ae0a3e)
Omega workflows per unit (`scout:<case>`, `examine:<case>`, `analyze:<case>`, `repair:<cand>:<attempt>`), each checkpointed through `store.checkpoints.save` on `workflow.checkpointed`; state-driven idempotent tool steps; journaled lab, repair, gate, PR and report effects; three lanes (one active run per role), lab semaphore (max 2, candidate verification first), backpressure at maxWaitingCases, scout pauses while a candidate is being verified, one candidate per fingerprint, bounded second repair attempt, gate evidence for another SHA treated as stale, health ticks, lease heartbeat, deadline admission close and drain grace, atomic report write.
- Tests: `npx vitest run apps/runner packages/state packages/agents`: 112 passed, 1 skipped.
- Tirion: `sess_cf598c39596bf82f` resumed twice (coordinator-r1, 982 s, and coordinator-r2, 358 s); both ended with "provider stream failed: Claude Code stopped before it answered". Tirion wrote coordinator.ts, tools.ts, workflows.ts and the unit tests.
- Fixed by me (Claude Code, the lead's agent A session), recorded honestly:
  - Bug: idle lanes woke each other in `finally` even when they made no progress, so three lanes ping-ponged forever in microtasks and starved timers and I/O (the whole suite hung). Now a lane wakes the others only after progress or a failure.
  - Bug: `check_gate` validated `GateEvidence` with `parseRecord`, which requires a `schemaVersion` that GateEvidence does not have. Now `GateEvidence.parse`.
  - Test scope: the smoke test counted every "control" observation of case 1, which also includes the candidate's verification control. It now checks the baseline control and exercises and additionally asserts the candidate replay and control both passed.
  - Removed an unused import and two scratch files Tirion left.

### 5. First independent task: one Omega handoff resumed after a hard stop
`apps/runner/test/handoff-resume.recovery.test.ts` with a real child process: the Scout agent step is checkpointed, the process SIGKILLs itself when `persist_plan` starts, a fresh process resumes with `runner.resume` from the stored checkpoint. The Scout model is not asked again for case 0 (calls: `crash scout 0`, `resume scout 1`, `resume scout 2`), the case is stored once with `decidedBy: model`, resumes = 1, `runner.crashed` precedes `runner.resumed`, event seqs have no gaps, the run completes.
- Tests: `npx vitest run --project recovery apps/runner`: 1 passed.
- Tirion: `sess_0fdf1c42b3ce40fa` (label handoff-resume, 82 s, success). No source change was needed.

### 6. HTTP API and CLI
`http.ts`: every route in docs/architecture.md, loopback only, 400 on bad IDs, 404 unknown, artifact reads realpath-confined and served as escaped `text/plain` with nosniff, SSE with `id:` = seq and reconnect from `Last-Event-ID` or `after`, polling fallback, 405 for non-GET, Host-header check against DNS rebinding, static `apps/web/dist` when present. `cli.ts`: doctor, lab up/down, run (`--target --profile --seed --duration --manifest --json --dry-run --lab real|fixture`), status, replay, resume, dashboard, report, each with `--help` and the documented exit codes (0 ok, 1 runtime, 2 usage/config, 3 capability unavailable, 4 lease held, 5 refused mismatch/no valid checkpoint, 6 not found). The run ID prints first.
- Tests: `npx vitest run apps/runner packages`: 157 passed, 1 skipped. Manual: `ENCORE_MODEL=policy node apps/runner/src/cli.ts run --profile smoke --seed 42 --lab fixture` exit 0 (3 cases reproduced, 3 findings, 3 candidates quality_pending with gate unverified, report written); `run --lab real` exit 3 with the capability message.
- Tirion: `sess_2e506179bbf15012` (cli-http 39 s permission_fail: it tried to read `.env.example`; cli-http-r1 233 s permission_fail: a compound shell command with `export`/`mktemp`; cli-http-r2 190 s success). I did not loosen Tirion's fail-on-ask mode; I resumed with narrower instructions.
- By me: the two CLI tests that expect "lab/repair not available" now skip themselves once the real `@encore/lab` / `@encore/repair` exports exist, so they will not break at integration.

### 7. Recovery drill and recovery tests (PRD 7; T13, T14, T15, T19, T23, repeated delivery)
`encore drill [--kill-after case-active|checkpoint|repair-complete|report|pr-create] [--seed N] [--lab real|fixture]`: starts a drill run as a child, waits at the named controller-owned barrier (`drill-barrier.json`, then `Atomics.wait`), validates the PID (barrier pid = child pid = lease pid, owner matches) before SIGKILL, resumes in a fresh process, checks the assertions and writes `runs/<id>/drill.json` with before/after counters. Fixture PR client (`ENCORE_FIXTURE_PR=1`, fixture lab only, records PRs in `fixture-prs.json`) for T19.
- Tests: `npx vitest run --project recovery`: 22 passed (4 files: handoff-resume, process-kill, drills, state-recovery). `npx vitest run --project unit`: 156 passed. typecheck, eslint and prettier clean.
- Manual drill: `ENCORE_MODEL=policy ENCORE_FIXTURE_LAB_DELAY_MS=400 node apps/runner/src/cli.ts drill --kill-after case-active --lab fixture --seed 7` exit 0; all 9 assertions PASS (1 completed case not repeated, 2 in-flight ops recovered under their original keys, 4 of 4 cases once and terminal, resumes 1, 197 events with no gaps, report totals match state).
- Tirion: `sess_b850aa4da74987b5` (label recovery, 752 s, success). Coordinator fixes Tirion made and I reviewed: a kill during the report write now records crash and resume; resuming a finished run changes nothing (repeated delivery); corrupt checkpoints are verified before anything is recorded so a refused resume leaves the unit untouched; a `manifest.json` whose recorded SHA or digest differs from the run record exits 5; checkpoint fallback emits `checkpoint.fallback`; the checkpoint drill waits until a case is finished. It also raised the timeout of the CLI usage tests to 30 s because they spawn many processes (not hiding a race). `ENCORE_FIXTURE_PR=1` also makes the fixture gate pass so a candidate reaches PR creation.

### 8. Overnight scheduling test and admission ordering fix
`apps/runner/test/overnight.unit.test.ts`: a real short overnight run (1.5 s deadline, 200 ms batches, 100 ms health ticks) asserts batches about one interval apart, health ticks from actor `health` separate from task events, exactly one `admission.closed` (reason deadline) with no `plan.proposed` after it, every case terminal, report written, `endedAt` after the deadline and no events past `endedAt + 5 s`. A regression case keeps a slow Scout running across the deadline.
- Bug fixed (found by Tirion through the new test): after the deadline an idle lane could emit `admission.closed` while a Scout was still planning, so `plan.proposed` followed it. `noteAdmission` now waits for running Scout units and also runs after the lanes exit.
- By me: per-test timeout 30 s in the coordinator and overnight test files (each test runs a whole pipeline, 1-4 s alone, more under parallel load); overnight drain grace in the test raised to 30 s, and the "no late events" bound kept at a fixed 5 s so the check is not loosened.
- Tests: `npx vitest run` (all projects) three times in a row: 180 passed, 1 skipped each time.
- Tirion: `sess_a78c81824ee08b09` (label overnight, 603 s, success).

## Tirion sessions

| Session | Label | Duration | Exit classification |
|---|---|---|---|
| sess_a3921691a348f5e2 | state | 310 s | failure (quota exhausted) |
| sess_a3921691a348f5e2 | state-r1 | 75 s | success |
| sess_7e8d8e5d90b3b5f9 | agents | 251 s | failure (quota exhausted) |
| sess_7e8d8e5d90b3b5f9 | agents-r1 | 90 s | success |
| sess_cf598c39596bf82f | coordinator | 524 s | failure (quota exhausted) |
| sess_cf598c39596bf82f | coordinator-r1 | 982 s | failure (provider stream failed) |
| sess_cf598c39596bf82f | coordinator-r2 | 358 s | failure (provider stream failed) |
| sess_0fdf1c42b3ce40fa | handoff-resume | 82 s | success |
| sess_2e506179bbf15012 | cli-http | 39 s | permission_fail (read of `.env.example`) |
| sess_2e506179bbf15012 | cli-http-r1 | 233 s | permission_fail (compound shell command) |
| sess_2e506179bbf15012 | cli-http-r2 | 190 s | success |
| sess_b850aa4da74987b5 | recovery | 752 s | success |
| sess_a78c81824ee08b09 | overnight | 603 s | success |

Briefs are in `.encore/tirion/*.md` (git-ignored), results in `.encore/tirion/*.json`.

## Final test results (22 Dec, 11:30 IST)

- `npx vitest run` (unit, smoke, recovery projects), three times in a row: 180 passed, 1 skipped (the opt-in real-model smoke).
- `ENCORE_SMOKE_REAL_MODEL=1 npx vitest run --project smoke packages/agents`: 1 passed (one real claude-code Scout call through Omega).
- `npm run typecheck`, `npx eslint apps/runner packages`, `npx prettier --check apps/runner packages`: clean.
- Manual `encore drill --kill-after case-active --lab fixture --seed 7`: exit 0, 9 of 9 assertions PASS.

## Integration points for the lead

All wiring of other agents' packages is in `loadRealDeps()` in `apps/runner/src/deps.ts` (lazy imports; a missing package gives a capability "not available in this build" and exit 3 for `run --lab real`).
- B (`@encore/lab`): `createCheckoutLab({ runsRoot: string, portBase: number }) : LabAdapter` (portBase from `ENCORE_PORT_BASE`, default 14000) and optional `resolveManifest(path) : TargetManifestResolved | Promise<...>` (falls back to `resolveManifestLocal`). The coordinator calls `lab.runCase({ runId, caseRecord, kind, sourceDir, artifactDir, signal })` with `artifactDir = runs/<id>/cases/<caseId>/` for baseline and `runs/<id>/repairs/<candId>/replay/<attempt>/` for candidate runs, and `caseRecord.attempt` set to the exercise attempt (1 to 3) or the repair attempt. Crash reconciliation reads `<artifactDir>/observation-<kind>-<attempt>.json`, so the lab must write it atomically before returning (the architecture layout already says so).
- C (`@encore/repair`): currently `(req) => runRepair(req, {})`. `RepairRequest.sandboxRoot = runs/<id>/repairs/<candidateId>`; crash reconciliation reads `<sandboxRoot>/candidate.json` and accepts it when its `attempt` matches. The returned `RepairResult.worktree` is stored in the journal and used for candidate replay.
- C (gate): `CoordinatorDeps.gate: (candidate: Candidate) => Promise<GateEvidence>`. Not wired for real runs yet (`gate: null` in `apps/runner/src/wiring.ts`, so candidates stay `quality_pending` with gate `unavailable`). Wire `createSonarClient(...)` there. Evidence whose `revision` is not the candidate SHA is treated as stale, never as passed.
- C (`@encore/report`): `buildReport(snapshot)`, `renderMarkdown`, `renderHtml`, `renderJson`; files written atomically as `report.json|md|html` through a journaled op.
- C (PR): `CoordinatorDeps.prClient = { findByHead(branch), createDraft({ branch, title, body }) }`, used only when `ENCORE_PUBLISH === "true"`. The CLI wires only the fixture PR client (`ENCORE_FIXTURE_PR=1` with `--lab fixture`); no real remote client is wired.

## Remaining risks

- Nothing here has run against B's real lab or C's real repair, gate and report; the CLI test that expects "lab not available" skips itself once the real lab is merged.
- A controller held at a drill barrier cannot renew its 15 s lease; the T15 "second resume exits 4" test relies on starting the second resume within that window (about 1 s in practice).
- Overnight batches, health ticks and deadline close are tested with a 1.5 s run only; the real 6 h 15 m run is still to be done (lead).
- Scout pauses while any candidate is in proposed, editing or replaying (verification priority). With slow real repairs this throttles exploration overnight; worth watching in the rehearsal.
- `ENCORE_FIXTURE_PR=1` also makes the fixture gate pass; fixture only, but note it when reading drill evidence.

## Interface requests

- No change to `packages/contracts` is needed. Requests for the lead: (1) wire the Sonar gate into `wiring.ts`; (2) confirm `createCheckoutLab` options and `runRepair` deps with B and C and adjust `loadRealDeps`; (3) `.env.example` could document `ENCORE_RUNS_DIR`, `ENCORE_FIXTURE_LAB_DELAY_MS`, `ENCORE_DRILL_BARRIER`, `ENCORE_HEALTH_INTERVAL_MS`, `ENCORE_BATCH_INTERVAL_MS` and `ENCORE_DRAIN_GRACE_MS`.
