# Encore

Encore runs a Node.js checkout queue worker under test, kills it at named points, and checks the database, the payment ledger and the receipts for duplicate or missing effects. When it finds a repeatable failure, it asks Tirion for a fix and replays the same failure against that fix on clean data. You get a replayable failure, a proposed patch, and evidence of whether the patch worked.

The bug it looks for is a common one. A worker charges a customer ₹500 and dies before saving the order. The queue hands the job to another worker, which charges the customer again.

> Built for WeMakeDevs Night Shift with Sonar's Tirion and SonarQube Cloud, and Future AGI's Omega. Sonar and Future AGI sponsor the hackathon.

## Status

Working, with real runs behind it: finding the failure, reproducing it three times against a passing control, getting a patch and regression test from Tirion, replaying the patch independently, and resuming Encore after it is killed.

Two things have not happened yet:

- **The six-hour qualifying run is pending.** No result is claimed for it. `PENDING: run ID, start and end times, totals, link to the sanitized evidence.`
- **The SonarQube Cloud gate is unverified.** There is no token or project yet, so no analysis has run on `main` or on any candidate. `PENDING: project URL, analysed commit, gate result.`

Because of the second point, Encore has not marked any repair as ready for review. Two repairs passed independent replay and stopped at `quality_pending`, and the report counts them as zero verified repairs.

## How it works

```mermaid
flowchart LR
  CLI["encore CLI"] --> C["Coordinator (Omega workflows)"]
  subgraph Roles["Omega roles"]
    S["Scout: picks the next case"]
    E["Examiner: explains the evidence"]
    M["Maintainer: picks a repair strategy"]
  end
  C --> S
  C --> E
  C --> M
  C --> L["Lab: Postgres, Redis, API, worker, mock provider"]
  L -->|"kill at H0 to H4"| W["Checkout worker"]
  L -->|"rows, charges, receipts"| I["Invariant checker (plain code)"]
  I --> C
  M --> T["Tirion, in a separate Git worktree"]
  T --> P["Diff policy and regression test"]
  P --> R["Independent replay and control"]
  R --> G["SonarQube Cloud gate lookup"]
  C --> DB[("SQLite run store: journal, checkpoints, events")]
  DB --> D["Dashboard and report"]
```

Scout, Examiner and Maintainer each make a bounded model call through Omega, and their output must match a strict schema. They choose cases and repair strategies. Pass or fail comes from the invariant checker, which is ordinary code, and a model cannot override it.

A case starts with a control that has no injected fault. If the control fails, the case is blocked and nothing is diagnosed from it. If it passes, Encore interrupts the worker at the chosen hook, then repeats the failure on fresh data.

| Hook | Where the worker is stopped |
| --- | --- |
| H0 | Before the charge |
| H1 | After the provider commits the charge, before the worker gets the response |
| H2 | After the response, before the order is saved |
| H3 | After the order is saved, before the receipt |
| H4 | After the receipt, before the job is completed |

The package layout, HTTP API and run directory are described in [docs/architecture.md](docs/architecture.md).

## Prerequisites

- macOS or Linux, with Git. Development was on macOS and CI runs on Ubuntu 24.04.
- Node.js 22.18 or newer. `.nvmrc` pins 26.13.0, the tested version.
- PostgreSQL 17 binaries (`initdb`, `pg_ctl`, `postgres`). Encore starts its own private cluster and does not touch a server you already run.
- Redis 8.12.2. The install steps can build it from source.
- For real model decisions, the `claude` CLI, signed in. An API model works too, if you set its key.
- For real repairs, [Tirion](https://www.tirioncode.com), signed in through Claude Code. The tested version is 0.5.0.983.
- For the quality gate, a SonarQube Cloud project and token.

Docker is not needed. The fixture run below needs only Git and Node.

## Install

```bash
git clone https://github.com/parth-garg01/encore.git
cd encore
npm ci
npm run build
npm run encore -- doctor
```

`doctor` lists what is ready and what is missing. It exits 0 when Node, SQLite and Omega work, even if optional parts such as Sonar are unavailable, so read the list.

You can try the full pipeline without Postgres, Redis, Tirion or a model:

```bash
ENCORE_MODEL=policy npm run encore -- run --profile smoke --seed 42 --lab fixture
```

This uses a simulated lab and simulated repairs. Everything it writes is labelled as a fixture, and the run is never qualifying.

### Set up the real lab

```bash
node ops/bootstrap.ts
```

If PostgreSQL is missing on macOS, run `brew install postgresql@17`, then set `ENCORE_PG_BIN` to its `bin` directory. If Redis is missing, build it:

```bash
node ops/bootstrap.ts --build-redis
export ENCORE_REDIS_BIN=/path/printed/by/bootstrap/redis-server
```

Set `ENCORE_REDIS_BIN` to the path the command prints. The lab does not search the build tool's own cache.

### Configuration

**Encore does not read `.env` by itself.** Copy the example, edit it, and load it into your shell:

```bash
cp .env.example .env
set -a; . ./.env; set +a
```

Everything has a default. `.env` is ignored by Git.

| Variable | Default | What it does |
| --- | --- | --- |
| `ENCORE_MODEL` | `claude-code:claude-sonnet-5-5` | Model for the three roles. Also `anthropic:<model>`, `openai:<model>`, or `policy` for fixed rules with no model |
| `ENCORE_MODEL_CALL_BUDGET` | `150` | Most model calls one run may make |
| `ENCORE_MODEL_CALL_TIMEOUT_S` | `120` | Time limit for one model call, in seconds |
| `ENCORE_TIRION_BIN` | `~/.local/bin/tirion` | Tirion executable |
| `TIRION_BUILD_BASE_MODEL` | `claude-sonnet-5-5` | Model Tirion uses for repairs |
| `SONAR_HOST_URL` | `https://sonarcloud.io` | SonarQube Cloud address |
| `SONAR_ORGANIZATION`, `SONAR_PROJECT_KEY`, `SONAR_TOKEN` | unset | Needed for gate lookups. Without them the gate is `unavailable` |
| `ENCORE_PORT_BASE` | `14000` | Postgres uses this port and Redis the next one |
| `ENCORE_PG_BIN` | search `PATH` | Directory with the PostgreSQL 17 binaries |
| `ENCORE_REDIS_BIN` | search `.encore/cache` | Redis 8.12.2 `redis-server` |
| `ENCORE_RUNS_DIR` | `runs` | Where run evidence is stored |
| `ENCORE_DASHBOARD_PORT` | see below | Dashboard port |
| `ENCORE_MAX_WAITING_CASES` | `8` | Planning pauses at this many waiting cases |
| `ENCORE_MAX_ACTIVE_LABS` | `2` | Cases running at once. Values above 2 are treated as 2 |
| `ENCORE_BATCH_INTERVAL_MS` | `600000` | Time between overnight batches |
| `ENCORE_HEALTH_INTERVAL_MS` | `60000` | Time between health events |
| `ENCORE_DRAIN_GRACE_MS` | `900000` | Time allowed to finish work after the deadline |

The dashboard uses `--port` first, then `ENCORE_DASHBOARD_PORT`, then `ENCORE_PORT_BASE` + 20, then 4173.

Some names in `.env.example` have no effect on a run in this revision: `ENCORE_TIRION_TIMEOUT_S`, `ENCORE_REPAIR_MAX_FILES`, `ENCORE_REPAIR_MAX_LINES`, `ENCORE_LAB_ROOT`, `ENCORE_ALLOWED_REPO` and `ENCORE_SANDBOX_ROOT`. The repair limits are fixed at 600 seconds, 10 files and 400 changed lines. The Tirion profile is always `claude_code`. Setting `ENCORE_PUBLISH=true` does not open a pull request on a real run either, because no real GitHub client is connected.

## Run it

Check the plan first. A dry run creates nothing.

```bash
npm run encore -- run --target checkout --profile smoke --seed 42 --dry-run
npm run encore -- run --target checkout --profile smoke --seed 42
```

The second command uses the real lab, the model and Tirion. It prints the run ID first. It starts the lab and stops it at the end, so you do not need `lab up` beforehand. Do not commit in this checkout while a run is active: Encore will refuse to resume a run whose source commit has changed.

```bash
npm run encore -- status --run latest
npm run encore -- report --run latest --formats html,md,json
npm run encore -- dashboard --run latest
```

The reports are written to `runs/<run-id>/`. The dashboard listens on 127.0.0.1 and is read-only. Stop it with Ctrl+C.

The profiles are `smoke` (3 cases), `drill` (4), `standard` (8) and `overnight` (two cases per batch until the deadline). The overnight command is:

```bash
npm run encore -- run --target checkout --profile overnight --duration 6h15m
```

Every command supports `--help`. Exit codes are 0 for success, 1 for a runtime failure, 2 for a usage or configuration error, 3 for a missing capability, 4 when another controller holds the run, 5 when Encore refuses a changed source or has no valid checkpoint, and 6 when a run or case is not found.

### What a real run looks like

`run_20261222T101217Z_2a4673` ran on 22 December 2026 at commit `138c7f6`, with the real lab, `claude-code:claude-sonnet-5-5` and real Tirion. It took 3 minutes 43 seconds. All three cases reproduced three times out of three, and all three controls passed. The run used 9 model calls.

For its H3 case, the worker was stopped after saving the order and before sending the receipt:

| Order | Without a fault | Baseline, interrupted | Patched, interrupted |
| --- | --- | --- | --- |
| A | 1 charge, 1 order, 1 receipt | 2 charges, 2 orders, 1 receipt | 1 charge, 1 order, 1 receipt |
| B | 1 charge, 1 order, 1 receipt | 1 charge, 1 order, 1 receipt | 1 charge, 1 order, 1 receipt |

A and B are separate orders from the same customer for the same ₹500. B is there to catch a lazy fix that removes duplicates by customer and amount, which would drop a real purchase.

Tirion produced patches for two of the three findings. Each came with a regression test that failed on the original code and passed on the patch. The third attempt asked for a permission that Encore does not grant, so it was stopped and recorded as `needs_human`.

## Expected failure

The example app in [examples/checkout](examples/checkout/README.md) is broken on purpose. Its worker charges, saves the order, sends the receipt and completes the job, with no idempotency key on the charge or receipt and no unique constraint on the order. Do not fix it in the baseline, because it is what Encore is meant to find.

With one interruption and a single delivery, order A ends like this:

| Hook | Successful charges | Orders | Receipts |
| --- | --- | --- | --- |
| H0 | 1 | 1 | 1 |
| H1 | 2 | 1 | 1 |
| H2 | 2 | 1 | 1 |
| H3 | 2 | 2 | 1 |
| H4 | 2 | 2 | 2 |

The smoke test passes when it detects the H2 failure:

```bash
npx vitest run --project smoke packages/lab
```

Use that path rather than `npm run test:smoke` if you want to avoid model use. The full smoke suite calls real Tirion when it is installed, unless you set `ENCORE_SKIP_REAL_TIRION=1`.

## Replay a failure and its repair

Take a case ID from the report and replay it on the original code:

```bash
npm run encore -- replay --run RUN_ID --case CASE_ID --revision baseline
```

A replay that reproduces the failure prints `verdict fail` and still exits 0, since the command itself worked. The checkout must be at the commit the run started from.

To replay a repair, use the lab's own replay command on the candidate's worktree:

```bash
node packages/lab/src/cli.ts replay \
  --case runs/RUN_ID/cases/CASE_ID/case.json \
  --source runs/RUN_ID/repairs/CANDIDATE_ID/CANDIDATE_ID-a1/examples/checkout \
  --out .encore/candidate-replay
```

This command exits 0 for pass, 1 for fail, 2 for inconclusive and 3 for blocked. Use `-a2` for a second attempt.

There is also `encore replay --revision candidate`, but do not rely on it for a real run in this revision. It uses the root of the candidate worktree as the app source, not `examples/checkout` inside it. Its passing test uses the fixture lab. The automatic replay during a run uses the right directory.

Review the patch at `runs/RUN_ID/repairs/CANDIDATE_ID/patch.diff`. The same change is on a local branch named `encore/repair/<finding-id>/a<attempt>`. Encore never merges or pushes it.

## Recovery drill

This tests a crash of Encore itself, not the checkout worker. The drill starts a run, kills the Encore process at a chosen point, resumes it in a new process and checks the result.

```bash
ENCORE_MODEL=policy npm run encore -- drill --kill-after case-active --seed 7
```

The other points are `checkpoint`, `repair-complete` and `report`. `pr-create` works only with `--lab fixture`, since a drill never opens a real pull request. `ENCORE_MODEL=policy` replaces the three roles with fixed rules, but with the real lab Tirion still makes the repairs and uses your plan.

For a drill with no Tirion or model use:

```bash
ENCORE_MODEL=policy npm run encore -- drill --kill-after case-active --lab fixture --seed 7
```

The drill checks that finished work was not repeated, interrupted operations were recovered under their original IDs, every case appears once, the event log has no gaps, and the report matches the stored state. It writes the details to `runs/<run-id>/drill.json`.

All four real-lab points passed 9 of 9 checks on 22 December 2026. **These drills used the `policy` model and are non-qualifying.**

| Point | Run |
| --- | --- |
| `case-active` | `run_20261222T094858Z_e6b322` |
| `checkpoint` | `run_20261222T095327Z_c3e6df` |
| `report` | `run_20261222T100229Z_af7cf6` |
| `repair-complete` | `run_20261222T100702Z_d31952` |

An earlier `report` drill, `run_20261222T095707Z_52f54e`, failed three checks because a commit landed while it was running. Encore refused to resume against changed source, which is what it should do.

To resume a run that stopped for any other reason:

```bash
npm run encore -- resume --run RUN_ID
```

## Teardown

If you started the lab with `lab up`, stop it with the run ID it printed. The same command cleans up after a run that crashed and will not be resumed.

```bash
npm run encore -- lab down --run RUN_ID
```

This stops only processes the lab started and keeps the evidence. To delete everything Encore created, make sure no run is active, then:

```bash
rm -rf runs .encore node_modules
git worktree prune
git for-each-ref --format='%(refname:short)' refs/heads/encore/repair | xargs git branch -D
```

The first line permanently deletes your run evidence, and the last deletes the local repair branches.

## Isolation limits

The lab uses synthetic orders, a mock payment provider and loopback addresses. Each case gets its own database, queue prefix and payment ledger. Before stopping a process, the lab checks that its command line carries the lab's labels.

This separates test data. It is not a security sandbox. The lab runs its services and the checkout code as ordinary processes under your user account, so only point it at code you trust. Tirion works in a separate Git worktree, and its diff is rejected if it touches protected files such as the hooks or the provider. Some diff checks are pattern-based and could miss something, which is why every patch is also replayed independently and still needs your review.

A passing result covers the cases that ran. It does not prove exactly-once delivery.

## Supported target

Encore supports one adapter, `bullmq-checkout@1`, and one CLI target, `checkout`. To try another local app of the same shape, commit it to a Git repository, add an `encore.manifest.json` modelled on [the example](examples/checkout/encore.manifest.json), and check it:

```bash
npm run encore -- run --manifest /path/to/encore.manifest.json --dry-run
```

The app needs the same worker, API, migration and provider layout, and must call hooks H0 to H4. The manifest cannot contain commands or remote URLs, and paths that leave the target directory are rejected. Only the included example has been tested end to end.

## Model costs

Each run has a hard limit on role calls (`ENCORE_MODEL_CALL_BUDGET`), and every call has a time limit. A role gets two tries. If both fail or the budget runs out, Encore uses its fixed rules and records `decidedBy: "policy"` with the reason. Tirion repairs are not part of that budget. They are limited to two attempts per candidate and 600 seconds each.

By default the roles and Tirion share your Claude plan, so one can exhaust the other's quota. The three-case run above used 9 role calls. Two cases every ten minutes for 6 hours 15 minutes could pass the default limit of 150 at that rate, so set the budget before an overnight run. The `qualifying` label is set from the model chosen at the start. It does not change if later decisions fall back to rules, so check `decidedBy` in the event log too.

## Troubleshooting

**`doctor` says Redis is unavailable, but bootstrap finds it.** `doctor` looks only at `ENCORE_REDIS_BIN` and `PATH`. Trust `node ops/bootstrap.ts`, or set the variable.

**A setting in `.env` is ignored.** Load it into the shell as shown under Configuration.

**Port already in use.** Set `ENCORE_PORT_BASE` to a free range, for example 15000.

**Exit 4.** Another process holds the run. After a crash, the hold expires within 15 seconds.

**Exit 5 on resume or baseline replay.** The commit or manifest changed. Check out the commit in `runs/<run-id>/manifest.json`.

**A repair is `needs_human`.** Read `tirion-result.json` in its repair directory. The causes seen so far are an exhausted plan quota and Tirion asking for a permission. Encore keeps Tirion in `fail-on-ask` mode on purpose.

**A repair stays at `quality_pending`.** The SonarQube gate is not configured or has no result for that exact commit. Encore looks results up but does not upload an analysis, so setting the token alone does not pass a local candidate.

**The dashboard shows no page.** Run `npm run build`.

**npm warns about skipped install scripts.** The Redis build is started by `ops/bootstrap.ts`, not by `npm ci`.

## Checks

```bash
npm run check
npm run test:unit
npm run test:integration
npm run test:recovery
npx playwright install chromium
npm run test:e2e
```

`npm run verify`, `npm run verify:evidence` and `npm run test:sponsors` are not implemented in this revision. Each prints `BLOCKED` and exits 2. Test results and remaining work are in the [final report](docs/final-report.md), and fixed defects are in the [defect register](docs/defects.md).

## Sponsor tools and AI use

**Tirion (Sonar)** wrote much of Encore during the event, and it is the product's repair worker. Encore runs it without prompts in a separate worktree, then checks the diff and runs the regression test itself.

**SonarQube Cloud (Sonar)** has a CI scan step and a gate lookup for the exact candidate commit. The scan step has been skipped in every CI run so far because no token is set, and the lookup has been tested only against HTTP test doubles.

**Omega (Future AGI)** runs Scout, Examiner and Maintainer as checkpointed workflows and resumes them after a crash. Encore keeps its own journal of external actions, because Omega runs an interrupted tool step again on resume.

**Claude Code** ran the lead and three implementation agents that planned, wrote, reviewed and tested code alongside Tirion. It also provides the default model for the roles and for Tirion. The [handoffs](docs/handoffs/) say which parts each tool wrote.

## Links

- [Demo script](docs/demo-script.md). `PENDING: video link.`
- [Sponsor feedback](docs/sponsor-feedback.md), a draft that has not been submitted
- [Build diary](docs/build-diary.md)
- [Night Shift](https://www.wemakedevs.org/hackathons/nightshift), [Tirion](https://www.tirioncode.com) and [Omega](https://github.com/future-agi/omega)
- `PENDING: SonarQube Cloud project and six-hour evidence links.`

## License

[MIT](LICENSE)
