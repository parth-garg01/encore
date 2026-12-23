# Encore

Encore runs a Node.js checkout queue worker under test, kills it at named points, and checks the database, the payment ledger and the receipts for duplicate or missing effects. When it finds a repeatable failure, it asks Tirion for a fix and replays the same failure against that fix on clean data. You get a replayable failure, a proposed patch, and evidence of whether the patch worked.

The bug it looks for is a common one. A worker charges a customer ₹500 and dies before saving the order. The queue hands the job to another worker, which charges the customer again.

> Built for WeMakeDevs Night Shift with Sonar's Tirion and SonarQube Cloud, and Future AGI's Omega. Sonar and Future AGI sponsor the hackathon.

**[Watch the demo video](https://youtu.be/bqtaoTpP7f0)** (2:41) · **[Read the morning report](morning-report/README.md)**

## What the agents do

Encore has three agents, and they run on Omega. Each one gets a single narrow job, a fixed list of workflow steps and a strict output format. They work through a run in this order, without anyone prompting them:

| Agent | What it decides | What it may use |
| --- | --- | --- |
| **Scout** | Where to stop the worker next, how the queue delivers the job, and which orders to send. It looks at what has been covered and picks the biggest gap. | Reads approved source files and saves a plan |
| **Examiner** | What the evidence means: the likely cause, the effect on the customer, and the smallest set of orders worth keeping. | Runs the control, the interruption and the repeats in the lab, then records its analysis |
| **Maintainer** | Which repair to try, in which files, and with what regression test. It can also decide that a person should look instead. | Asks Tirion for the patch, replays it, checks the quality gate and records the review |

**Tirion writes the patch.** It works in its own Git worktree and never touches your checkout.

**The agents do not grade their own work.** Ordinary code counts the charges, orders and receipts and sets the verdict. A model cannot change it.

If Encore is killed part way through, `encore resume` picks up from the last checkpoint and does not repeat finished cases. The [recovery drill](#recovery-drill) proves this by killing it on purpose.

### Run the agents

With Node, PostgreSQL 17, a signed-in `claude` CLI and Tirion installed:

```bash
git clone https://github.com/parth-garg01/encore.git
cd encore
npm ci && npm run build
node ops/bootstrap.ts --build-redis
npm run encore -- run --target checkout --profile smoke --seed 42
```

This took about five minutes on our Mac. All three agents make real decisions, the lab stops real worker processes, and Tirion writes real patches. To watch it live, open a second terminal in the same directory:

```bash
npm run encore -- dashboard --run latest
```

No model or Tirion? This runs the same steps with fixed rules and a simulated lab, and needs only Git and Node:

```bash
ENCORE_MODEL=policy npm run encore -- run --profile smoke --seed 42 --lab fixture
```

[Install](#install) and [Run it](#run-it) have the details.

## Status

Encore finds the failure, reproduces it three times against a passing control, gets a patch and regression test from Tirion, and replays the patch independently. It can also resume after its own process is killed.

The six-hour qualifying run is done. `run_20261222T173353Z_8d1471` ran for 6.25 hours on commit `8adfbcd`, with the real lab, real Tirion and `claude-code:claude-sonnet-5-5`, and passed `verify:evidence --expect overnight`. The numbers are [below](#the-six-hour-run). Its sanitized evidence is in [evidence/overnight](evidence/overnight). The [run log](runs/overnight-run_20261222T173353Z_8d1471.log) lists every event with its time.

**The SonarQube Cloud quality gate passes on `main`.** The scan of `3138a51` on 23 December met all six conditions, with 95.6% coverage on new code. The first analysis flagged 70 issues, and 17 are still open in older code. The current result is on the [project page](https://sonarcloud.io/project/overview?id=parth-garg01_encore).

**One repair has been through the whole loop.** On 23 December, `run_20261223T064259Z_4ff215` found the duplicate charge, Tirion wrote the patch, the replays passed, and Encore pushed the commit to [draft pull request 1](https://github.com/parth-garg01/encore/pull/1). SonarQube passed that exact commit, `3176df1`. Encore read the result and marked the repair `ready_for_review`. The [log](runs/repair-gate-run_20261223T064259Z_4ff215.log) shows each step. Encore did not merge it, and we leave it open: `main` keeps the bug because the example checkout is what Encore tests. The path after a failed gate, a second attempt by Tirion, has run only in tests.

The overnight run came before this step existed, so none of its repairs is marked as ready for review. All 16 repairs from the six-hour run passed independent replay and stopped at `quality_pending`. The report counts them as zero verified repairs.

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

A case starts with a control that has no injected fault. If the control fails, the case is blocked and nothing is diagnosed from it. If it passes, Encore interrupts the worker at the chosen hook, then repeats the failure on fresh data.

A patch has to pass more than the case it was written for. Encore replays it on that case, on new orders, and on up to two earlier problem cases, each with its own control. Every replay includes two separate orders from the same customer for the same amount.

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
- For the quality gate, a SonarQube Cloud project and token. To get a gate for repairs, also the GitHub CLI `gh`, signed in.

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
```

The build goes into `.encore/cache`, where the lab looks for it. It took 54 seconds in a fresh clone on our Mac, and `doctor` then found Redis with no extra settings.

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
| `ENCORE_MODEL_CALL_BUDGET` | `150` | Most model calls one run may make. The six-hour run needed 156, so raise this for an overnight run |
| `ENCORE_MODEL_CALL_TIMEOUT_S` | `120` | Time limit for one model call, in seconds |
| `ENCORE_TIRION_BIN` | `~/.local/bin/tirion` | Tirion executable |
| `TIRION_BUILD_BASE_MODEL` | `claude-sonnet-5-5` | Model Tirion uses for repairs |
| `SONAR_HOST_URL` | `https://sonarcloud.io` | SonarQube Cloud address |
| `SONAR_ORGANIZATION`, `SONAR_PROJECT_KEY`, `SONAR_TOKEN` | unset | Needed for gate lookups. Without them the gate is `unavailable`. With `ENCORE_PUBLISH=true` and a public project, the token can stay unset |
| `ENCORE_PUBLISH` | `false` | `true` pushes each repair that passes replay to `encore/repair/<finding>` on `origin` and opens a draft pull request to `main`. Encore never merges it. It needs `gh` in a Homebrew folder, `/usr/local/bin` or `/usr/bin` |
| `ENCORE_GITHUB_REPO` | unset | `owner/name` of the repository, needed to publish. It must match `origin`, and `gh` must be signed in |
| `ENCORE_GATE_TIMEOUT_S`, `ENCORE_GATE_POLL_S` | `1200`, `20` | How long to wait for the gate of a pull request, and the time between checks |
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

Some names in `.env.example` have no effect on a run in this revision: `ENCORE_TIRION_TIMEOUT_S`, `ENCORE_REPAIR_MAX_FILES`, `ENCORE_REPAIR_MAX_LINES`, `ENCORE_LAB_ROOT`, `ENCORE_ALLOWED_REPO` and `ENCORE_SANDBOX_ROOT`. The repair limits are fixed at 600 seconds, 10 files and 400 changed lines. The Tirion profile is always `claude_code`.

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

Every run ends with a one-page morning note, `morning.html` and `morning.md`, beside the full report. It says what broke, what was fixed, what went wrong on Encore's side and what needs a decision. `encore report --run latest --voice` also reads it out into `morning.m4a` on a Mac.

A run page has five tabs: Timeline, Findings, Cases, Events, and Report and setup. Each has its own address, such as `#/runs/RUN_ID/findings`, so you can link to it. If any cases were blocked, one line at the top says how many, and the Cases tab gives the reasons.

The profiles are `smoke` (3 cases), `drill` (4), `standard` (8) and `overnight` (two cases per batch until the deadline). The overnight command is:

```bash
ENCORE_MODEL_CALL_BUDGET=300 npm run encore -- run --target checkout --profile overnight --duration 6h15m
```

Keep the machine on power and awake for the whole run. Afterwards, check the evidence and make a sanitized copy:

```bash
npm run verify:evidence -- --run RUN_ID --expect overnight
npm run export:evidence -- --kind overnight --run RUN_ID
npm run export:evidence -- --check evidence/overnight
```

The export stays on your machine. Read it before you share it.

Every command supports `--help`. Exit codes are 0 for success, 1 for a runtime failure, 2 for a usage or configuration error, 3 for a missing capability, 4 when another controller holds the run, 5 when Encore refuses a changed source or has no valid checkpoint, and 6 when a run or case is not found.

### The six-hour run

`run_20261222T173353Z_8d1471` ran from 23:03:53 IST on 22 December to 05:18:53 IST on 23 December 2026. Encore itself did not crash or resume, and the longest gap in agent work was 9.8 minutes. All 156 role decisions came from the model, with no fallback to fixed rules.

It planned 76 cases and ran the lab 404 times: 280 times on the original code and 124 times on patches. It stopped a worker 323 times.

| Result | Cases |
| --- | --- |
| Reproduced | 62 |
| Passed | 4 |
| Inconclusive | 2 |
| Blocked | 8 |

**Those 62 cases are not 62 bugs.** Encore groups them into 16 findings by hook, delivery pattern and broken rule. The findings overlap too. They all come from one weakness in the example app: a repeated job is not safe, because the charge, the order and the receipt have no protection against being done twice.

The four passes are the H0 cases with a single delivery, where the worker stops before it has done anything. In the two inconclusive cases every attempt failed, but the attempts did not break the same set of rules, so Encore did not call the failure repeatable.

The eight blocked cases are a bug in our lab, D-032. All eight combined a concurrent duplicate delivery with two worker stops, at H0, H2, H3 and H4. The lab received a signal from a worker it had already stopped and gave up on the case.

The same bug affected two H1 cases without blocking them, `case_20261222T193359Z_d858e9` and `case_20261222T212353Z_c74c38`. In all six of their interrupted attempts, the second stop was counted at H1 but happened before the new worker got there. The failures they recorded are real, and no patch replay was affected. It does mean that this combination was not tested as planned at any hook during the run.

We fixed D-032 after the run, in `ce14377`. The same combination then passed 35 of 35 executions on the real lab, across H0 to H4. That is a test of the lab, and it does not change the results of the six-hour run.

Tirion made 16 repair attempts, one for each finding, and all succeeded on the first try. Each patch came with a regression test that failed on the original code and passed on the patch. All 124 replays and controls passed.

Here is one finding, case `case_20261222T183353Z_2573a7`. The worker was stopped at H2, after the charge and before the order was saved. All three attempts gave the same counts.

| Order | Without a fault | Original, interrupted | Patched, interrupted |
| --- | --- | --- | --- |
| A | 1 charge, 1 order, 1 receipt | 2 charges, 1 order, 1 receipt | 1 charge, 1 order, 1 receipt |
| B | not in this case | not in this case | 1 charge, 1 order, 1 receipt |

A and B are separate orders from the same customer for the same ₹500. Encore adds B to the replay to catch a lazy fix that removes duplicates by customer and amount, which would drop a real purchase.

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

A replay that reproduces the failure prints `verdict fail` and still exits 0, since the command itself worked. The checkout must be at the commit the run started from, or Encore refuses. For the six-hour run that is `8adfbcd`.

To replay the latest repair for the same case:

```bash
npm run encore -- replay --run RUN_ID --case CASE_ID --revision candidate
```

Both commands add a new observation to the run. If the run is evidence you want to keep unchanged, copy `runs/RUN_ID` to another directory and set `ENCORE_RUNS_DIR` to that directory first.

The lab also has its own replay command, which does not need the run store:

```bash
node packages/lab/src/cli.ts replay \
  --case runs/RUN_ID/cases/CASE_ID/case.json \
  --source runs/RUN_ID/repairs/CANDIDATE_ID/CANDIDATE_ID-a1/examples/checkout \
  --out .encore/candidate-replay
```

It exits 0 for pass, 1 for fail, 2 for inconclusive and 3 for blocked. Use `-a2` for a second attempt.

It does not check the commit, so it also works from newer code. Pass `--source examples/checkout` to replay on the original app.

We ran both commands by hand on a copy of the six-hour run, for the H2 case above. `encore replay --revision candidate` passed. The lab command exited 1 on the original code, where order A had 2 charges, and 0 on the patch, where it had 1. A replay by hand uses only the orders in the case. It does not add order B, as the replays inside a run do.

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

The drill checks that finished work was not repeated, interrupted operations were recovered under their original IDs, every case appears once, the event log has no gaps, the report matches the stored state, and no Tirion process is left behind. It writes the details to `runs/<run-id>/drill.json`.

The latest real-lab drill is `run_20261223T005941Z_7e92c7`, on commit `a27e140`, killed at `case-active`. It passed all 10 checks and `verify:evidence --expect recovery`, and took about four and a half minutes. All three of its repairs stopped at `quality_pending`. Its evidence is in [evidence/recovery](evidence/recovery/run_20261223T005941Z_7e92c7).

**All our real-lab drills used the `policy` model and are non-qualifying.** The six-hour run had no crash, so it does not test recovery.

The other three points passed the same 10 checks on the same commit:

| Point | Run |
| --- | --- |
| `checkpoint` | `run_20261223T010622Z_0ecebb` |
| `report` | `run_20261223T011024Z_ab26de` |
| `repair-complete` | `run_20261223T011436Z_b8601c` |

Our drills on 22 December had only 9 checks, and they missed a real bug, D-035. Tirion survived when Encore was killed, and the resumed run started a second Tirion in the same directory. Encore now stops the old one and confirms it is gone before it tries again. The tenth check covers this.

An earlier `report` drill, `run_20261222T095707Z_52f54e`, failed three checks because a commit landed while it was running. Encore refused to resume against changed source, which is what it should do.

### If Encore is killed

**Resume the run, even if you no longer need it.** Tirion keeps running after Encore is killed, and only a resume stops it. This is D-036, which is open. A process from a regression test can also be left behind, and a resume does not look for that one.

If you will not resume, find the leftover processes and stop the ones that belong to that run:

```bash
pgrep -fl tirion
```

To resume a run:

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

The diff policy also protects `migrations`, even though the example manifest lists it as editable. A patch therefore cannot add a unique constraint to the orders table, and Tirion uses a database lock instead.

A passing result covers the cases that ran. It does not prove exactly-once delivery.

## Supported target

Encore supports one adapter, `bullmq-checkout@1`, and one CLI target, `checkout`. To try another local app of the same shape, commit it to a Git repository, add an `encore.manifest.json` modelled on [the example](examples/checkout/encore.manifest.json), and check it:

```bash
npm run encore -- run --manifest /path/to/encore.manifest.json --dry-run
```

The app needs the same worker, API, migration and provider layout, and must call hooks H0 to H4. The manifest cannot contain commands or remote URLs, and paths that leave the target directory are rejected. Only the included example has been tested end to end.

## Model costs

Each run has a hard limit on role calls (`ENCORE_MODEL_CALL_BUDGET`), and every call has a time limit. Encore retries a temporary failure up to four times over about two minutes, and retries unusable output once. If that fails, the budget runs out or the plan quota is used up, it falls back to fixed rules, records `decidedBy: "policy"` with the reason, and marks the run as non-qualifying for good.

Tirion repairs are not part of that budget. Each attempt may take 600 seconds. A second attempt happens only if the first patch fails replay or the quality gate. If Tirion itself fails, the repair goes to `needs_human`.

By default the roles and Tirion share your Claude plan, so one can exhaust the other's quota. The six-hour run used 156 role calls and 16 Tirion sessions for 76 cases, with the limit set to 300.

## Troubleshooting

**A setting in `.env` is ignored.** Load it into the shell as shown under Configuration.

**Port already in use.** Set `ENCORE_PORT_BASE` to a free range, for example 15000. This also applies to `npm run verify` and the integration tests. One of our `verify` attempts failed because old test services still held port 16000.

**Exit 4.** Another process holds the run. After a crash, the hold expires within 15 seconds.

**Exit 5 on resume or baseline replay.** The commit or manifest changed. Check out the commit in `runs/<run-id>/manifest.json`.

**A case is `blocked` with "barrier was reached by pid".** This is D-032, described under the six-hour run, and it says nothing about your app. Update to `ce14377` or later.

**A good patch is `rejected` for `dedupe-by-customer-amount`.** This is D-037, which is open. The rule stops patches that find duplicates by customer and amount. It can also reject one that looks up the order by its ID, if customer and amount are ordinary column values a line or two away. Read `patch.diff` before you trust the rejection.

**A good patch is `needs_human` after an H1 case with two stops.** This is D-034, which is open. A patch that charges only once reaches H1 only once, so the lab cannot make the second stop and reports `inconclusive`. Review that patch yourself.

**A repair is `needs_human`.** Read `tirion-result.json` in its repair directory. The causes seen so far are an exhausted plan quota, Tirion asking for a permission and Tirion reaching its time limit. Encore keeps Tirion in `fail-on-ask` mode on purpose.

**Tirion hangs until its time limit on macOS.** On our Mac, reading `~/Documents` blocked for programs started from the terminal, and Tirion hung when its worktree was under that folder. An unanswered macOS privacy prompt is the likely reason. Check the terminal's access under Privacy & Security, Files and Folders, or keep the repository outside `~/Documents`.

**A repair stays at `quality_pending`.** The SonarQube gate is not configured or has no result for that exact commit. Encore looks results up but does not upload an analysis, so setting the token alone does not pass a local candidate. With `ENCORE_PUBLISH=true`, the `repair-gate` workflow scans the pull request and Encore waits for that result. If the workflow fails before the scan, the wait ends without a result, so check the workflow run.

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

Two more commands run groups of checks. Add `-- --plan` to either one to see what it would do without running anything.

`npm run verify` runs every local suite. The smoke suite makes one real Tirion edit, unless you set `ENCORE_SKIP_REAL_TIRION=1`. All 7 suites passed on `a27e140`, with the real edit included.

`npm run test:sponsors` makes a real Omega handoff, a real Tirion edit and a SonarQube lookup, and uses your Claude plan. We ran it on `811eaac`. Omega passed, SonarQube was blocked because it was not configured then, and Tirion failed by reaching its 600-second limit. The same Tirion test passed in 21 seconds when repeated alone. The [final report](docs/final-report.md) covers what we know about the timeout.

Test results and remaining work are in the [final report](docs/final-report.md), the test coverage is in the [acceptance matrix](docs/acceptance.md), and defects are in the [defect register](docs/defects.md).

## Sponsor tools and AI use

**Tirion (Sonar)** wrote much of Encore during the event, and it is the product's repair worker. Encore runs it without prompts in a separate worktree, then checks the diff and runs the regression test itself.

**SonarQube Cloud (Sonar)** has a CI scan step and a gate lookup for the exact candidate commit. The scan step was skipped until a token was set on 23 December, and first ran on `2007959`. The lookup for pull requests also gave the right results for two public projects. When a repair is published and its gate fails, the failed conditions and issues go to the Maintainer and to Tirion for the second attempt. That loop has been tested only with test doubles.

**Omega (Future AGI)** runs Scout, Examiner and Maintainer as checkpointed workflows and resumes them after a crash. Encore keeps its own journal of external actions, because Omega runs an interrupted tool step again on resume.

**Claude Code** ran the lead and three implementation agents that planned, wrote, reviewed and tested code alongside Tirion. It also provides the default model for the roles and for Tirion. The [handoffs](docs/handoffs/) say which parts each tool wrote.

## Links

- [Demo video](https://youtu.be/bqtaoTpP7f0) and the [script](docs/demo-script.md) behind it
- [Sponsor feedback](docs/sponsor-feedback.md), a draft that has not been submitted
- [Build diary](docs/build-diary.md)
- [Night Shift](https://www.wemakedevs.org/hackathons/nightshift), [Tirion](https://www.tirioncode.com) and [Omega](https://github.com/future-agi/omega)
- Six-hour evidence: [evidence/overnight](evidence/overnight). Start with [report.md](evidence/overnight/report.md).
- [SonarQube Cloud project](https://sonarcloud.io/project/overview?id=parth-garg01_encore)

## License

[MIT](LICENSE)
