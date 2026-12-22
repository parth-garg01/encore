# Engineering report

**Interim report, written on 22 December 2026 against commit `138c7f6`.** The items marked `PENDING` must be filled in from real results before this is final.

## Where things stand

- **Local build: complete.** The lab, runner, Omega roles, repair worker, report and dashboard are integrated, and CI passed on `8dc93e7`.
- **Repair: replay passed, quality check pending.** Two Tirion patches passed their regression tests and independent replay. Neither is ready for review, because no quality gate has run.
- **Omega and Tirion integration: complete.** Both have been used in real runs.
- **SonarQube Cloud: blocked.** There is no token or project. The gate is unverified.
- **Six-hour qualifying run: pending.**
- **Event submission: pending.** Nothing has been submitted.

## Runs

### Real model, real lab and real Tirion

These are smoke runs of a few minutes, marked qualifying by Encore. None of them is the six-hour run.

`run_20261222T062136Z_ebf308`, commit `f268fa0`. One of three cases reproduced and two were wrongly blocked. The run exposed D-005 and D-006.

`run_20261222T062810Z_fe3736`, commit `757619b`. All three cases reproduced. Two patches passed their regression tests and were then wrongly rejected, which exposed D-007. The third repair stopped on the plan quota.

`run_20261222T101217Z_2a4673`, commit `138c7f6`, 3 minutes 43 seconds. All three cases reproduced three times each and their controls passed. It used 9 role calls and saved 24 checkpoints. Repair results:

- `cand_20261222T101235Z_c092c6`: 5 files, 57 lines, Tirion session `sess_bf823a7eee0fff68`. The regression test failed on the baseline and passed on the patch. Replay and control passed all 19 invariant checks. State: `quality_pending`.
- `cand_20261222T101432Z_bbed49`: 5 files, 70 lines, session `sess_96bf171ca3a37d4b`. Same results and state.
- `cand_20261222T101401Z_5f5748`: session `sess_38de1e72246594ff` asked for a permission and was stopped after 23 seconds. State: `needs_human`.

The report for this run says zero verified repairs, because it counts only those with a passed gate.

### Recovery drills

All of these used the real lab and the `policy` model. **They are non-qualifying.**

- `case-active`, `run_20261222T094858Z_e6b322`: 9 of 9 checks. Two operations in flight were recovered.
- `checkpoint`, `run_20261222T095327Z_c3e6df`: 9 of 9.
- `report`, `run_20261222T095707Z_52f54e`: 3 checks failed. A commit landed during the drill, and Encore correctly refused to resume with exit 5.
- `report` again, `run_20261222T100229Z_af7cf6`: 9 of 9.
- `repair-complete`, `run_20261222T100702Z_d31952`: 9 of 9.

The `pr-create` point runs only against the fixture lab.

### Six-hour run

`PENDING`

- Run ID:
- Source commit:
- Start and end, UTC and IST:
- Active duration:
- Model, and how many decisions fell back to rules:
- Cases planned, finished, reproduced, passed, inconclusive and blocked:
- Distinct findings:
- Repairs by final state:
- Interruptions or manual actions:
- Evidence link and digests:

## Reviewable patch

The suggested patch for review is `cand_20261222T101432Z_bbed49`, commit `85eba371c12462ed621e6de8206c6afe37bcc306`, on the local branch `encore/repair/fnd_20261222T101307Z_f3ee64/a1`. Its digest is `sha256:0c717e051864d0650e1eb68655a18dd199b7e2cb0a1cd47829f1703a8da06ad4`.

It gives each charge and receipt an idempotency key based on the order ID, and takes a lock before checking for and inserting the order. The regression test is `examples/checkout/test/regression/interrupted-checkout.test.ts`.

One point for the reviewer: the patch adds no unique constraint on `orders.order_id`. The lock protects only code that goes through `insertOrder`.

`PENDING: a link a signed-out reviewer can open.` The branch and patch exist only locally.

## Test results

After the third integration, `e301098`, the lead recorded:

- `npm run check`: passed
- Unit: 416 passed, 1 skipped
- Smoke: 2 of 2
- Integration: 36 of 36, with real Postgres 17 and Redis 8.12.2
- Recovery: 22 of 22
- Browser: 26 of 26, against the dashboard's fixture server
- Dashboard build: passed

After the D-005 and D-006 fixes, lab integration passed 37 of 37. After the D-007 fix, the runner unit tests passed 52 of 52.

CI run `51028703537` on `8dc93e7` passed. CI runs the checks, the unit, integration and recovery tests with coverage, the build and the browser tests. It does not run the smoke tests. The SonarQube step was skipped.

`PENDING: full results on the final commit, clean-clone result, and SonarQube analysis of the final main.`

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
- Defect fixes: `4881579`, `a891317`, `4cc3495`, `757619b`, `4be2442`, `8dc93e7`

## Handoffs

**[Agent A, runtime](handoffs/A.md).** Built the state store, Omega roles, coordinator, API, CLI and recovery drill. It fixed a loop that hung idle lanes and a gate record parsing error. Its tests used fixtures only, and the lead connected and tested the real packages later.

**[Agent B, lab](handoffs/B.md).** Built the checkout app and lab, and showed the H2 double charge with real services. Tirion's sandbox could not start Postgres or Redis, so Agent B ran those tests itself. It also wrote part of the case engine after Tirion's quota ran out.

**[Agent C, review](handoffs/C.md).** Built the repair worker, gate rules, report and dashboard. It ran a real constrained Tirion edit. The gate client was tested only against HTTP test doubles, and the dashboard only against its fixture server.

All three started at 18:10 IST on 21 December and were paused twice by the shared Claude plan limit.

## Defects

D-001 to D-008 are recorded as fixed in the [defect register](defects.md): one P0, three P1, three P2 and one P3. The P0 was a test that shut down a shared CI Redis server. It now stops only services it started.

Reading the code for this documentation turned up more issues. They are not in the register yet, and no severity has been agreed.

1. `encore replay --revision candidate` passes the worktree root to the lab, not `examples/checkout` inside it. The automatic replay adds that path. The CLI test misses this because it uses the fixture lab. This was found by reading the code and has not been reproduced on the real lab.
2. Nothing loads `.env`, although `.env.example` says to copy it there.
3. Six settings in `.env.example` have no effect on runs. The README lists them.
4. `verify`, `verify:evidence` and `test:sponsors` are placeholders that print `BLOCKED` and exit 2.
5. A run keeps its qualifying label even if later decisions fall back from the model to rules.
6. `doctor` does not find Redis in the lab's cache. It also suggests a `--model` flag that does not exist, and says `ENCORE_PUBLISH=true` opens draft pull requests, which it does not on a real run.
7. `bootstrap.ts --build-redis` does not put the binary where the lab looks, so `ENCORE_REDIS_BIN` must be set by hand.

Known limits: some diff checks are pattern-based, results from Tirion vary between runs, and only the included example app has been tested.

## Outstanding actions

Owner:

1. Create the SonarQube Cloud project and token, then add the CI secret and variables.
2. Approve any push, pull request, publication or submission.
3. Record the video and check every participant's registration.
4. Review and submit the sponsor feedback.

Engineering:

1. Finish the six-hour run and fill in its section above.
2. Decide on the seven issues above and fix any P0 or P1.
3. Implement `verify` and `verify:evidence`, then run them.
4. Decide how a local candidate commit gets a SonarQube analysis.
5. Test a clean clone from the README, including the candidate replay command.
6. Publish a reviewed, sanitized evidence set.
7. Get a SonarQube result for the final `main`, then replace every `PENDING` marker.
