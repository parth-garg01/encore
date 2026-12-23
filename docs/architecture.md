# Encore architecture and frozen interfaces

This file is owned by the lead. The three implementation agents build against it. Change it only through the lead.

## Runtime and toolchain

- Node.js `>=22.18` (tested on 26.13.0, pinned in `.nvmrc`). Node runs the TypeScript sources directly through type stripping, so the code uses only erasable syntax: no `enum`, no `namespace`, no parameter properties. Relative imports carry the `.ts` extension.
- npm workspaces, one root `package-lock.json`. Workspace packages export `./src/index.ts`.
- TypeScript 6.0 in strict mode with `noUncheckedIndexedAccess`. `npm run typecheck` covers every package except `apps/web`, which has its own Vite tsconfig.
- Vitest projects: `unit`, `smoke`, `integration`, `recovery`. File suffix decides the project: `*.unit.test.ts`, `*.smoke.test.ts`, `*.integration.test.ts`, `*.recovery.test.ts`. Cross-package suites live in `tests/<layer>/`.
- SQLite is the built-in `node:sqlite` (`DatabaseSync`). No native SQLite dependency.

## Where things run (no Docker on the build machine)

Docker is not installed on the build machine, and installing Docker Desktop needs admin rights. The PRD allows the harness to stop "its own labeled worker container or managed child process", so the lab uses managed child processes:

| Service | How it runs | Isolation |
|---|---|---|
| PostgreSQL 17 | A private cluster created with `initdb` under `.encore/lab/<labset>/pg`, on a loopback port, started with `pg_ctl`. Binaries come from `ENCORE_PG_BIN` or `PATH`. The user's own Postgres server is never touched. | One database per case: `lab_<case suffix>` |
| Redis 8.12.2 | `redis-memory-server` builds it from download.redis.io source on first use. A shared prebuilt binary may sit at `<main checkout>/.encore/cache/redis-binaries/8.12.2/redis-server`. Set `ENCORE_REDIS_BIN` to use it. | One BullMQ prefix per case: `enc:<caseId>` |
| Mock payment provider | Node HTTP process from `examples/checkout/provider`, with its own SQLite ledger file per execution | Ledger at `cases/<caseId>/exec/<kind>-<attempt>/provider-ledger.sqlite`, outside the candidate tree |
| Checkout worker | Node child process with labels in env (`ENCORE_RUN_ID`, `ENCORE_CASE_ID`, `ENCORE_LAB_ID`) | Only the harness that started it may stop it, after it checks the PID and labels |
| Coordinator | `apps/runner` process, outside the lab | Survives worker crashes. Owns all Git and process control |

CI uses real `postgres:17` and `redis:7.4` service containers through `ENCORE_CI_PG_URL` and `ENCORE_CI_REDIS_URL`. When those variables are set, the lab uses them in place of starting its own servers.

### Port plan (loopback only)

Each worktree sets `ENCORE_PORT_BASE`, so parallel worktrees never collide:

| Worktree | `ENCORE_PORT_BASE` |
|---|---|
| lead / main | 14000 |
| A · runtime (`build/runtime`) | 15000 |
| B · lab (`build/lab`) | 16000 |
| C · review (`build/review`) | 17000 |

Offsets from the base: `+0` Postgres, `+1` Redis, `+2..+9` per-case providers and barrier control servers (allocated by the lab), `+20` runner HTTP API and dashboard. Tests that need free ports may also ask the OS for port 0.

## Model access (Omega roles)

`ENCORE_MODEL` selects the Omega model provider. Agent A implements every option:

- `claude-code:<model>` (default). A custom Omega `ModelProvider` runs the user's own unmodified `claude` binary, tool-free. This mirrors Omega's official `claude-code` backend (`omega code-worker --provider claude-code`). Arguments: `-p --output-format json --permission-mode default --tools "" --strict-mcp-config --mcp-config {"mcpServers":{}} --setting-sources "" --model <model>`. The prompt goes in on stdin. `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and `CLAUDECODE` are removed from the child env. Encore never reads, stores or forwards Claude credentials.
- `anthropic:<model>`, `openai:<model>` and the like use `createProviderFromModel` from `@future-agi/omega-core` when the matching API key is set.
- `policy` is a deterministic rule provider for CI and offline tests. Runs that use it are recorded `qualifying: false`, and every decision is labelled `decidedBy: "policy"`.

Every role call goes through Omega (`AgentWorkflowRunner` with `agentStep`), with a distinct instruction, a bounded call (`ENCORE_MODEL_CALL_TIMEOUT_S`, per-run `ENCORE_MODEL_CALL_BUDGET`), and output parsed with the strict schemas in `@encore/contracts` (`ScoutDecision`, `ExaminerDecision`, `MaintainerDecision`). If a call fails or the budget is exhausted, the step falls back to the policy decision. The event and record then say so (`decidedBy: "policy"`, reason given), so no model result is ever faked.

## Verified preflight facts (21 Dec 2026)

- Omega 1.9.0: `defineWorkflow`, `agentStep`, `toolStep`, `AgentWorkflowRunner({ runtime, agents: [agent.spec], onEvent })`, `workflow.checkpointed` events, and `runner.resume(wf, { input: cp.state.input }, { checkpoint: cp })`. Pass `agent.spec`, not the `agent()` wrapper, in the runner's `agents` list. A probe SIGKILLed during a tool step. On resume, the model step was reused, but the in-flight tool step ran again. Encore therefore journals every external effect itself (PRD 7.3–7.4).
- Tirion 0.5.0.983 lives at `~/.local/bin/tirion`. Select the provider with `TIRION_BUILD_PROVIDER_PROFILE=claude_code` and `TIRION_BUILD_BASE_MODEL=claude-sonnet-5-5`; the CLI flag form fails without a settings record. Headless form: `tirion --prompt @file --format result-json --timeout N --prompt-permission-mode fail-on-ask -C <dir> --no-subagents`. Result fields include `final_text`, `outcome.status`, `exit_classification`, `session_id`, `usage`, `error` and `exit_code`. Exit codes: 0 ok, 1 failed or stopped, 2 bad command, 75 connection lost (safe to rerun), 143 timeout.

## Run directory layout (frozen)

```
runs/<runId>/
  state.sqlite              # A: runs, cases, observations, findings, candidates, events, journal, leases, checkpoints
  events.jsonl              # A: append-only, written from committed state, rebuildable
  manifest.json             # A: versions, source SHA, config digest, start/end, workload, interruptions
  checkpoints/              # A: gen-<n>.json + digest, previous generation kept
  cases/<caseId>/           # B: case.json, observation-<kind>-<attempt>.json, rows.json, logs/*.log, replay.txt
    exec/<kind>-<attempt>/  # B: provider-ledger.sqlite and receipt sink, one per execution (control, exercise, replay)
  repairs/<candidateId>/    # C: request.md, tirion-result.json, patch.diff, policy.json, gate.json, candidate.json
  report.json|md|html       # C: morning report
```

Artifact reads served over HTTP must resolve (realpath) inside `runs/<runId>/`.

## Package ownership and seams

| Package | Owner | Exports other packages rely on |
|---|---|---|
| `packages/contracts` | Lead | Schemas, state machines, IDs, `LabAdapter`, `RepairRequest`, `RepairResult`, `RunSnapshot`, API response types, `redact`, `plainText` |
| `packages/state` | A | `openRunStore(runDir)`: runs, cases, observations, findings, candidates, events (`append`, `after(seq)`), journal (`begin`, `complete`, `get`), lease, checkpoints. `snapshot(): RunSnapshot` |
| `packages/agents` | A | `createEncoreOmega(config)`, Scout, Examiner and Maintainer roles, model providers (`claude-code`, `policy`, API) |
| `apps/runner` | A | CLI (`node apps/runner/src/cli.ts`), coordinator, scheduler, HTTP API (`/api/runs...`, SSE `/api/runs/:id/stream?after=N`), static serving of `apps/web/dist` |
| `packages/lab` | B | `createCheckoutLab(opts): LabAdapter`, `resolveManifest(path): TargetManifestResolved`, `checkInvariants(...)` |
| `examples/checkout` | B | The target app: API, worker, provider, migrations, `encore.manifest.json`, `src/lab-hooks.ts` |
| `packages/repair` | C | `runRepair(req: RepairRequest, deps): Promise<RepairResult>`, `validateDiff(...)`, `createSonarClient(...)`, `reconcileDraftPr(...)`, `publishCandidate(...)` |
| `packages/report` | C | `buildReport(snapshot: RunSnapshot): ReportRecord`, `renderMarkdown`, `renderHtml`, `renderJson` |
| `apps/web` | C | Dashboard (React + Vite), built to `apps/web/dist` |

### HTTP API (read-only, loopback, implemented by A, consumed by C)

| Route | Response type |
|---|---|
| `GET /api/runs` | `ApiRunsResponse` |
| `GET /api/runs/:id` | `ApiRunResponse` |
| `GET /api/runs/:id/events?after=N` | `ApiEventsResponse` (polling fallback) |
| `GET /api/runs/:id/stream?after=N` | `text/event-stream`. Each SSE `id:` is the event `seq` and `data:` is one `EventRecord`. Clients reconnect with `Last-Event-ID` or `after` |
| `GET /api/runs/:id/findings/:findingId` | `ApiFindingResponse` |
| `GET /api/runs/:id/report` | `ReportRecord` |
| `GET /api/runs/:id/artifacts/<relative path>` | `text/plain`, run-dir-confined |

IDs are validated with the contract regexes. A bad ID gets 400, and an unknown ID gets 404.

## Safety rules every agent follows

- Synthetic data only. Loopback only. No production endpoints, real payments or remote writes. Remote push and PR creation are lead-only and need explicit authorization.
- Target code never receives Docker access, Git credentials or publishing tokens. The coordinator owns Git and process control.
- Repairs edit only `editablePaths` from the manifest, in a disposable worktree. The checker, hooks, provider, ledger and expectations are protected.
- Commit after every feature or bug fix, with its tests. Before each commit, run the targeted tests, run `npm run typecheck` and `npx eslint <changed paths>`, and run `git diff --cached --check`. Use conventional messages (`feat(lab): ...`, `fix(state): ...`, `test(recovery): ...`). Do not touch lead-owned files: root configs, `package.json` and lockfile, `packages/contracts`, CI and `docs/architecture.md`. Ask the lead for any change there.
