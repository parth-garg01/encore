# Engineering report

**Interim report, updated on 23 December 2026.** The six-hour run used commit `8adfbcd`. The defects, commands and later tests are described as of `a65a735`. Items marked `PENDING` need real results before this is final.

## Where things stand

- **Local build: complete.** The lab, runner, Omega roles, repair worker, report and dashboard are integrated, and CI passed on `8adfbcd`.
- **Six-hour qualifying run: complete.** It passed `verify:evidence --expect overnight`. The sanitized evidence is in [evidence/overnight](../evidence/overnight).
- **Repair: replay passed, quality check pending.** All 16 Tirion patches from the six-hour run passed their regression tests and independent replay. None is ready for review, because no quality gate has run.
- **Omega and Tirion integration: complete.** Both were used throughout the six-hour run.
- **SonarQube Cloud: connected on 23 December, gate passing on `main`.** The CI scan of `main` ran on `2007959`. Of 70 flagged issues, 31 led to code changes in `318a37a` and 39 were left with reasons. The scan of `3138a51` passed the gate, with 95.6% coverage on new code and 17 issues still open in older code. One repair has been analysed: `3176df1` in [pull request 1](https://github.com/parth-garg01/encore/pull/1), from `run_20261223T064259Z_4ff215`, passed with 88.9% coverage on new code, and Encore marked it `ready_for_review`. The 16 overnight repairs have not been analysed.
- **Demo video: made, not uploaded.** The [demo script](demo-script.md) lists its shots and sources.
- **Event submission: pending.** Nothing has been submitted.

## Runs

### Six-hour run

- Run ID: `run_20261222T173353Z_8d1471`
- Source commit: `8adfbcd0a8e6fadb2a4050b189bc4bbfd0568d58`
- Start: 17:33:53 UTC, 23:03:53 IST, on 22 December 2026
- End: 23:48:53 UTC on 22 December, 05:18:53 IST on 23 December
- Duration: 6.25 hours. The longest gap in agent work was 9.8 minutes, against a limit of 15.
- Model: `claude-code:claude-sonnet-5-5`. All 156 decisions came from the model: 76 by Scout, 64 by Examiner and 16 by Maintainer. None fell back to rules. The limit was 300.
- Cases: 76 planned and 76 finished. 62 reproduced, 4 passed, 2 were inconclusive and 8 were blocked.
- Lab executions: 404, with 280 on the original code and 124 on patches
- Interruptions the lab caused: 323 worker stops
- Interruptions to Encore: no crash and no resume
- Findings: 16
- Repairs: 16 attempts, one for each finding, all at `quality_pending`. None is `ready_for_review`.
- Evidence: 1,015 files in [evidence/overnight](../evidence/overnight). The digest of its `SHA256SUMS` file is `sha256:c7c6b8db5301554f5ad3e5cd8769b930ee13c06527f5c63d8dd5615eb1f94f8c`.

**The 62 reproduced cases are not 62 bugs, and the 16 findings are not 16 separate bugs either.** Encore opens a finding for each combination of hook, delivery pattern and broken rules. All 16 come from the same weakness in the example app, which has nothing to stop a repeated job from charging, saving or sending a receipt again. The report's own headline says "16 distinct defects", which overstates it.

The eight blocked cases are a lab bug, D-032. Each combined a concurrent duplicate delivery with two worker stops. A worker the lab had already stopped triggered a second barrier hold, and the lab blocked the case instead of guessing. The cases were split evenly between H0, H2, H3 and H4.

The bug also affected all six interrupted executions of two H1 cases, `case_20261222T193359Z_d858e9` and `case_20261222T212353Z_c74c38`. Their second worker stop was counted at H1 but happened before the replacement reached the hook. The `fail` verdicts are real, and no candidate replay was affected. So 6 of the 323 worker stops were not at the point the record gives, and the run has no result for this combination as planned at any hook.

D-032 was fixed after the run, in `ce14377`. On the real lab the combination failed 5 of 5 executions before the fix and passed 35 of 35 after it, across H0 to H4. That does not change the results above.

In the two inconclusive cases, both concurrent duplicates at H4, all attempts failed but did not break the same set of rules. The four passes are H0 with a single delivery, where nothing has happened yet when the worker stops.

Each patch had a regression test that failed on the original code and passed on the patch. Each was then replayed on its own case, on new orders and on up to two earlier problem cases, with a control for each. That makes 62 replays and 62 controls, and all passed. Each included two separate orders from one customer for the same amount.

### Earlier runs with the real model, real lab and real Tirion

These are smoke runs of a few minutes, marked qualifying by Encore.

`run_20261222T062136Z_ebf308`, commit `f268fa0`. One of three cases reproduced and two were wrongly blocked. The run exposed D-005 and D-006.

`run_20261222T062810Z_fe3736`, commit `757619b`. All three cases reproduced. Two patches passed their regression tests and were then wrongly rejected, which exposed D-007. The third repair stopped on the plan quota.

`run_20261222T101217Z_2a4673`, commit `138c7f6`, 3 minutes 43 seconds. All three cases reproduced three times each and their controls passed. It used 9 role calls and saved 24 checkpoints. Repair results:

- `cand_20261222T101235Z_c092c6`: 5 files, 57 lines, Tirion session `sess_bf823a7eee0fff68`. The regression test failed on the baseline and passed on the patch. Replay and control passed all 19 invariant checks. State: `quality_pending`.
- `cand_20261222T101432Z_bbed49`: 5 files, 70 lines, session `sess_96bf171ca3a37d4b`. Same results and state.
- `cand_20261222T101401Z_5f5748`: session `sess_38de1e72246594ff` asked for a permission and was stopped after 23 seconds. State: `needs_human`.

`run_20261222T151719Z_d073c7`, commit `17fde0a`, 5 minutes 21 seconds. All three cases reproduced, all three patches passed every replay and control, and `verify:evidence` passed. This was the last real check before the six-hour run.

Every report says zero verified repairs, because it counts only those with a passed gate.

### Rehearsals

Both used the real lab and the `policy` model for 15 minutes. **They are non-qualifying.**

- `run_20261222T101632Z_4dfa6f`, commit `138c7f6`: the controller exited with code 13 part way through. This exposed D-011, which would have ended a six-hour run too.
- `run_20261222T153343Z_48bf33`, commit `8adfbcd`: finished by itself and passed every evidence check except `overnight`, as expected for a short policy run.

### Recovery drills

All of these used the real lab and the `policy` model. **They are non-qualifying.** The six-hour run had no crash, so it adds nothing here.

The current result is `run_20261223T005941Z_7e92c7`, on commit `a27e140`, killed at `case-active` with seed 7:

- Start and end: 00:59:41 to 01:04:16 UTC on 23 December, about 4.5 minutes
- Drill checks: 10 of 10, including the new `no-editor-left`
- Recovered: one lab execution and one Tirion repair that were in flight
- Cases: 4, with 3 reproduced and 1 passed, in 36 lab executions
- Repairs: 3, all passed replay and stopped at `quality_pending`
- `verify:evidence --expect recovery` and the export check: passed
- Evidence: 97 files in [evidence/recovery](../evidence/recovery/run_20261223T005941Z_7e92c7)

It ran in a clone at the same commit.

**The drills before it missed a real bug, D-035.** Tirion survived when the controller was killed, and the resumed run started a second Tirion at the same worktree path. The two overlapped for about 10 seconds. Two drills on `ff457a6` showed it:

- `run_20261223T003242Z_a30826` made it visible. The lead stopped that drill by hand, so it counts as neither passed nor failed.
- `run_20261223T004912Z_eff629` finished and passed the 9 checks that existed then. The defect register lists it as affected too, so those 9 checks were not enough.

After the fix, the retry stops the old editor and its helpers and confirms they are gone, or sends the repair to a person. In the current drill it stopped 7 processes first.

The other three points also passed 10 of 10 on `a27e140`:

- `checkpoint`, `run_20261223T010622Z_0ecebb`
- `report`, `run_20261223T011024Z_ab26de`: the report was being written at the kill and was recovered.
- `repair-complete`, `run_20261223T011436Z_b8601c`: the repair was recovered under its original ID.

These older drills ran on `6517d77` and `8dc93e7`, before the D-014, D-015 and D-021 fixes changed the resume code:

- `case-active`, `run_20261222T094858Z_e6b322`: 9 of 9 checks. Two operations in flight were recovered.
- `checkpoint`, `run_20261222T095327Z_c3e6df`: 9 of 9.
- `report`, `run_20261222T095707Z_52f54e`: 3 checks failed. A commit landed during the drill, and Encore correctly refused to resume with exit 5.
- `report` again, `run_20261222T100229Z_af7cf6`: 9 of 9.
- `repair-complete`, `run_20261222T100702Z_d31952`: 9 of 9.

The `pr-create` point runs only against the fixture lab.

## Reviewable patch

The suggested patch for review is `cand_20261222T183410Z_8fadef` from the six-hour run, commit `dc79af6a38de63632686c4316b1ecb0a1ac87ab3`, on the local branch `encore/repair/fnd_20261222T183410Z_b6b747/a1`. Its digest is `sha256:bd195660f125a42ad9c9bba21313fb58ca3df74c2ae087bc8eb1d0d53d3796ea`. It changes 4 files and 80 lines, and Tirion wrote it in session `sess_b0e9f4f72573dfe7`.

It fixes `case_20261222T183353Z_2573a7`, where a worker stopped at H2 charged order A twice in all three attempts. It gives each charge and receipt an idempotency key based on the order ID, and takes a lock before checking for and inserting the order. The regression test, `examples/checkout/test/regression/retry-idempotency.test.ts`, covers H1 to H4 with two orders of equal value.

One point for the reviewer: the patch adds no unique constraint on `orders.order_id`, because the diff policy protects migrations. The lock protects only code that goes through `insertOrder`.

`PENDING: a link a signed-out reviewer can open.` The branch and patch exist only locally.

## Test results

The lead recorded these on `8adfbcd`, the commit of the six-hour run:

- Unit: 641 passed, 1 skipped
- Smoke, real lab: 2 passed, 1 skipped
- Integration, real Postgres and Redis: 37 of 37
- Browser: 26 of 26, against the dashboard's fixture server
- Dashboard build: passed
- CI run `51097192355`: passed, with the SonarQube step skipped

CI runs the checks, the unit, integration and recovery tests with coverage, the build and the browser tests. It does not run the smoke tests. The lead's last separate recovery run was on `f29232b`, with 23 of 23 passed.

After the run, `npm run verify` passed all 7 suites on `ff457a6`, with the real Tirion test turned off:

- Unit: 684 passed, 1 skipped
- Smoke: 1 passed, 2 skipped
- Integration: 42 passed
- Recovery: 23 passed
- Browser: 26 passed
- Checks and build: passed

An earlier attempt failed because old test services still held port 16000.

With the D-035 fix and the real Tirion test turned on, `npm run verify` also passed all 7 suites on `a27e140`: 694 unit tests with 1 skipped, 2 smoke tests with 1 skipped, 42 integration, 23 recovery and 26 browser tests.

`npm run test:sponsors` on `811eaac` gave a mixed result. Omega passed with two calls to Haiku 4.5. SonarQube was blocked because it was not configured then. Tirion failed by reaching its 600-second limit, and the same Tirion test passed in 21 seconds when repeated alone.

We know part of the reason. On this Mac, opening `~/Documents` blocked for programs started from the terminal, and a plain directory read reproduced it. Tirion reads parent folders when it starts, so three later sessions with worktrees under that folder hung while opening it. The likely reason is an unanswered macOS privacy prompt, which is not proven. The sponsor check ran in a temporary folder and stopped at a later startup step, so its link to this is only probable.

The candidate replay commands were run by hand on a copy of the six-hour run, for `case_20261222T183353Z_2573a7`. `encore replay --revision candidate` passed all 13 checks. The lab command exited 1 on the original code, with 2 charges for order A, and 0 on the patch, with 1. `encore replay --revision baseline` was refused, as designed, because the checkout was no longer at `8adfbcd`.

In a fresh GitHub clone of `ff457a6`, `npm ci`, `npm run build`, `doctor` and the README's fixture smoke run worked. The full `--build-redis` build took 54 seconds, and `doctor` then found Redis and Postgres without `ENCORE_REDIS_BIN`.

The full T26 test then passed in a new clone of `a65a735`, using only README commands. The smoke run `run_20261223T010854Z_f72f26` used the real model, lab and Tirion for five minutes. All three cases reproduced, and `verify:evidence` passed. A replay on the original code reproduced the fault and a replay of the patch passed. The `case-active` drill, `run_20261223T011408Z_f93263`, passed 10 of 10 checks. This was a clean directory on the development Mac, not a second computer.

Two of the three repairs in that smoke run reached `quality_pending`. The third was a sound-looking patch that our own policy rejected by mistake, which is D-037. It was not replayed, so we cannot say that it was correct.

The tabs in `2007959` added a browser test. There are now 14, each run at two sizes, so the suite has 28.

The [acceptance matrix](acceptance.md) maps T01 to T26 to these tests.

The scan of `3138a51` passed the quality gate on 23 December. See the [project page](https://sonarcloud.io/project/overview?id=parth-garg01_encore) for the current result.

## Features and commits

**Foundation**

- Workspace and license: `eb966d9`
- Shared schemas and state machines: `f3667bf`
- CI: `77ce3f7`, `eb32948`, `066a766`, `0b3e1ca`, `35547ff`, `a3d58a4`, `4932bfd`, `581332f`
- Architecture and diary: `351cf3f`
- Dashboard build step: `2beaaa9`

**Runtime, Agent A, merged in `e301098`**

- Run store, journal, lease and checkpoints: `a41a6e1`
- Omega roles and model providers: `7e04605`
- Runner groundwork and fixture lab: `69aa1c2`
- Coordinator: `0ae0a3e`
- Resume of a saved handoff after a kill: `9f651a7`
- HTTP API and CLI: `e35cd65`
- Recovery drill: `9456851`
- Overnight scheduling test and admission fix: `a7128f7`

**Lab, Agent B, merged in `a0b334d`**

- Example checkout: `90a9777`
- Manifest and invariant checker: `740e386`
- Private Postgres, Redis and process control: `73141db`
- Interruptions, verdicts and clean replay: `99dd178`
- Hook and acceptance tests: `f4cf0eb`, `66de750`
- Regression test harness: `5f06f18`
- Barrier tests: `67aa262`

**Review, Agent C, merged in `6e044e7`**

- Tirion repair worker and diff policy: `fd0d2b3`
- SonarQube lookup, draft pull request logic and review package: `63a8ee4`
- Real Tirion test: `3b98b62`
- Report: `6a0cd93`
- Dashboard: `37c2b35`
- Browser tests: `eaebff0`
- Replay and gate rules: `f8cbf05`

**Integration**

- Example dependencies: `78c5685`
- Real lab, Tirion and gate lookup connected to the coordinator: `f268fa0`
- Defect fixes D-001 to D-008: `4881579`, `a891317`, `4cc3495`, `757619b`, `4be2442`, `8dc93e7`

**After the audit**

- Qualifying label, candidate commit in replays, idle crash: `a23c4ea`
- Repair integrity: `7847b97`, `74b6218`
- Verdict for an unanswered order: `9e07600`
- Resume after failures: `4b02a02`, `5663c32`, `014b436`
- Wider candidate replays: `0500a77`, `17fde0a`
- Model retries: `824bb08`, `cd59330`
- Report and dashboard: `080499c`, `45ff4eb`, `f386456`, `787ba3a`
- Evidence checks and export: `8dbda6b`, `828c648`, `e02f5fb`, `d253be8`
- Acceptance tests: `9bc648c`, `866ebda`, `e0fca76`, `e4bce42`
- Run summary in the manifest: `ecfd9ca`

**After the six-hour run**

- `verify` and `test:sponsors`: `d984603`, `609851e`
- Service checks in `doctor` and the adapter guide: `f5cf3bd`
- Dashboard tests and blocked reasons: `1486b1c`, `6d77f79`
- Stale barrier holds in the lab: `ce14377`
- No repair after `needs-human`: `6a494df`
- Steadier health check in the overnight test: `ff457a6`
- Leftover Tirion after a crash: `69f90d2`, `7625212`
- Dashboard time label, and tabs with a list of every case: `e0c8cfb`, `2007959`
- SonarQube issues: `4ce3816`, `19baee8`, `93f2136`, `0e21e2d`, `15e2e4c`, `7ae735f`, merged in `318a37a`

## Handoffs

**[Agent A, runtime](handoffs/A.md).** Built the state store, Omega roles, coordinator, API, CLI and recovery drill. It fixed a loop that hung idle lanes and a gate record parsing error. Its tests used fixtures only, and the lead connected and tested the real packages later.

**[Agent B, lab](handoffs/B.md).** Built the checkout app and lab, and showed the H2 double charge with real services. Tirion's sandbox could not start Postgres or Redis, so Agent B ran those tests itself. It also wrote part of the case engine after Tirion's quota ran out.

**[Agent C, review](handoffs/C.md).** Built the repair worker, gate rules, report and dashboard. It ran a real constrained Tirion edit. The gate client was tested only against HTTP test doubles, and the dashboard only against its fixture server.

All three started at 18:10 IST on 21 December and were paused twice by the shared Claude plan limit.

## Defects

The [defect register](defects.md) lists 37 defects: five P0, sixteen P1, eleven P2 and five P3. All the P0 and P1 defects are fixed.

The most serious ones were found before the six-hour run. D-011 ended long runs part way through. D-012 and D-013 let code past the patch policy. D-017 could have accepted a patch that drops a real second order. D-032 (P1) was found in the run and fixed after it. D-035 (P1) was found in a drill the next morning. It did not affect the six-hour run, because Encore never crashed there.

Four are open:

- D-018 (P2): a pending quality gate is not checked again on resume.
- D-034 (P2): a correct patch that charges only once reaches H1 only once. An H1 case with two interruptions then ends inconclusive, and the patch goes to a person. This is safe but too strict.
- D-036 (P2): if Encore is killed and nobody resumes the run, Tirion keeps running until someone stops it. A regression test process can also be left behind. The expected harm is a wrongly rejected patch, not a false pass. This was found by reading the code.
- D-037 (P2): the rule against duplicates by customer and amount can reject a patch that looks up the order by its ID. This is safe but too strict, and we did not want to loosen a safety rule in the last hours.

Smaller issues that are not in the register:

1. The CLI does not load `.env`, although `.env.example` says to copy it there.
2. Six settings in `.env.example` have no effect on runs. The README lists them.
3. The example manifest lists `migrations` as editable, but the diff policy always protects it.
4. The report's headline calls findings "distinct defects", though several can share one cause.

Known limits: some diff checks are pattern-based, results from Tirion vary between runs, and only the included example app has been tested.

## Outstanding actions

Owner:

1. Approve any pull request or submission.
2. Upload the video, add its link to the README and check every participant's registration.
3. Review and submit the sponsor feedback.

Engineering:

1. Decide on D-018, D-034, D-036, D-037 and the smaller issues above.
2. Decide how a local candidate commit gets a SonarQube analysis.
3. Replace the remaining `PENDING` markers.
