# Acceptance matrix

This maps T01 to T26 from section 10.2 of the PRD to the tests that prove them. It was audited on 22 December 2026 against commit `138c7f6`. It was updated on 23 December for `8adfbcd` and the six-hour run, `run_20261222T173353Z_8d1471`. Each status comes from reading the test body, not its name. The update covers the rows whose defects were fixed, including D-019 and D-032 after the run, and T25 and T26. The other rows were not audited again.

Covered means the tests check the whole row. Partial means part of the row has no proof, or a known defect breaks it. Pending means the evidence comes from work outside this audit. No row is entirely without a test.

The evidence kinds are:

- Unit: in-process code with test doubles.
- Fixture: the real coordinator or CLI with a fixture lab or a fake Tirion. Some of these start and kill real processes.
- Real services: the lab with real Postgres, Redis, provider and worker processes.
- Browser: Playwright against the fixture server.
- Real run: saved evidence from a run with the real lab, the real model and real Tirion.

For the audit only the unit project was run, and the integration, recovery and browser tests were read. The lead session's test results on the later commits are in the [final report](final-report.md). IDs such as D-017 refer to [the defect register](defects.md).

| ID | Status | Evidence | Proof | What is missing |
| --- | --- | --- | --- | --- |
| T01 | Partial | Fixture | `apps/runner/test/cli.unit.test.ts`: "reports capabilities and environment presence, never values", "exits 2 on usage and configuration errors" | An installation from a fresh checkout. T26 will show it. |
| T02 | Covered | Real services | `packages/lab/test/lab-hooks.integration.test.ts`: "one charge, one order and one receipt, correctly linked" | |
| T03 | Partial | Real services | `lab-hooks.integration.test.ts`: "H0 before charge: the retried job finishes normally", "H1/H2/H3/H4: detects the expected baseline duplicate effects" | A repaired candidate that passes at every hook. |
| T04 | Partial | Real services, unit | `packages/lab/test/lab-cases.integration.test.ts`: "detects the expected baseline second charge after the lost response". `examples/checkout/test/provider-ledger.unit.test.ts`: "same key and identical body is replayed" | A repaired candidate that recovers with one charge and the original reference. |
| T05 | Partial | Real services | `lab-cases.integration.test.ts`: "duplicate-sequential" and "duplicate-concurrent", each ending "two queue messages for one logical order are observed and the baseline duplicate effects detected" | A repaired candidate with one fulfilment under both patterns. |
| T06 | Covered | Real services, fixture, unit | `lab-cases.integration.test.ts`: "both purchases complete under the no-fault control", "a customer-and-amount deduplication patch is rejected because order B is lost". `apps/runner/test/acceptance.unit.test.ts`: "a candidate that breaks a normal run is not accepted even when the replay passes". `apps/runner/test/replay.unit.test.ts`: "never verifies a candidate that drops the second of two equal orders" | The coordinator's rejection is proved with a simulated lab only. |
| T07 | Covered | Real services, unit | `lab-cases.integration.test.ts`: "is rejected explicitly and the original input stays unchanged" (amount). `examples/checkout/test/order-conflict.unit.test.ts`: "a different currency is an explicit conflict, and nothing is stored or enqueued" | Currency is proved with a database double only. |
| T08 | Covered | Real services | `lab-cases.integration.test.ts`: "a declined order has no successful charge, order or receipt; invalid input is rejected and not persisted" | |
| T09 | Covered | Real services | `lab-cases.integration.test.ts`: "two interruptions recover within the bounded stall limit and the baseline duplicates are counted", "three interruptions exceed maxStalledCount: the job ends failed (no infinite retries) and the verdict is honest", "%s: each interruption stops a different worker that is at the hook", for H0 to H4 with concurrent duplicate delivery | D-034 is open: a correct patch can end inconclusive at H1 with two interruptions. |
| T10 | Covered | Real services, unit | `lab-cases.integration.test.ts`: "a short Redis pause is retried and the case still reaches the true verdict", and the tests ending "going away mid-case gives an inconclusive verdict with evidence preserved, never a pass". `packages/lab/test/invariants.unit.test.ts`: "missing effects alone are inconclusive, and blocked in the control" | An unanswered order submission (D-022) is proved by unit tests only. |
| T11 | Covered | Real services | `lab-cases.integration.test.ts`: "use separate ledgers and datasets and never see each other's events" | |
| T12 | Covered | Real services, fixture | `lab-cases.integration.test.ts`: "a hook that is never reached makes the case inconclusive", "a worker that cannot start blocks the control instead of producing a diagnosis". `acceptance.unit.test.ts`: "an exercise that ends inconclusive/blocked opens no finding and starts no repair". `apps/runner/test/coordinator.unit.test.ts`: "blocks every case and never repairs when the no-fault control is broken" | |
| T13 | Covered | Fixture, process kill, unit | `apps/runner/test/process-kill.recovery.test.ts`: "kills the controller with a case active and resumes without repeating completed work". `handoff-resume.recovery.test.ts`: "finishes the run from the Scout checkpoint without asking the model again". `apps/runner/test/resume.unit.test.ts`: the groups "D-015: a unit that threw runs again on resume" and "D-021: a repair that was interrupted is finished on resume" | The real-lab drills used the `policy` model and ran before the D-015 and D-021 fixes. `PENDING: run ID and result of the real-lab drill on the current code.` |
| T14 | Covered | Fixture, unit | `apps/runner/test/state-recovery.recovery.test.ts`: "falls back to the previous generation and the journal, and completes", "refuses with exit 5 and preserves the run when every generation is corrupt", "refuses when the manifest it points at has another digest" | |
| T15 | Covered | Fixture, unit | `state-recovery.recovery.test.ts`: "exits 4 while the holder is alive, takes over when it dies and rejects the old generation". `packages/state/test/lease.unit.test.ts`: "rejects a second live owner, then hands over after expiry with a new generation" | |
| T16 | Covered | Fixture | `packages/repair/test/repair.unit.test.ts`: "T16: a refusal is rejected with its outcome kept, and nothing is committed or tested", "T16: a Tirion timeout (exit 143) keeps the partial edit as evidence and never commits it", "exit75 on attempt 1 is rejected and retryable; the partial diff is kept and the worktree reset", "malformed output is rejected even with exit 0". `apps/runner/test/resume.unit.test.ts`: "%s on the first attempt ends in needs_human with the outcome recorded", for seven kinds of failure. `apps/runner/test/coordinator.unit.test.ts`: "asks for no second repair when the maintainer chooses needs-human for attempt 2 (D-019)" | |
| T17 | Covered | Fixture, unit | `repair.unit.test.ts`: "protected edit is rejected with a protected violation and the worktree is removed", "mode retries is rejected for retries-disabled". `packages/repair/test/policy.unit.test.ts` covers dropped jobs and weakened assertions. `packages/repair/test/integrity.unit.test.ts`: "commits exactly the checked patch when the test leaves the checkout alone", "drops git-ignored files left by Tirion before the test runs and before the replay" | |
| T18 | Partial | Fixture, unit | `coordinator.unit.test.ts`: "treats gate evidence for another revision as stale, never passed", "never makes a third repair attempt: a failing gate gives attempt 2, then needs_human". `acceptance.unit.test.ts`: "a pending/unavailable/stale/unverified gate stays visible and is never approval". `packages/repair/test/sonar.unit.test.ts`: "never certifies a different revision: analyses for another SHA are stale" | D-018: a pending gate is not checked again. The real SonarQube Cloud gate is unverified because there is no token. |
| T19 | Covered | Fixture, unit | `apps/runner/test/drills.recovery.test.ts`: "pr-create: finds the pull request by its head branch and does not open another (T19)". `packages/repair/test/pr.unit.test.ts`: "T19: a crash after remote creation and before the local write does not create a duplicate" | |
| T20 | Covered | Unit, browser | `packages/lab/test/manifest.unit.test.ts`: "T20: rejects a src symlink that points outside the repo". `packages/contracts/test/contracts.unit.test.ts`: "manifest validation (T20)". `apps/runner/test/http.unit.test.ts`: "serves artifacts as plain text and keeps them inside the run directory". `tests/e2e/dashboard.spec.ts`: "11. hostile event text is rendered as text, never as markup" | |
| T21 | Covered | Unit, browser | `http.unit.test.ts`: "streams events and resumes from Last-Event-ID or after without gaps or duplicates". `dashboard.spec.ts`: "6. the feed reconnects without gaps or duplicates", "7. falls back to polling when the stream is unavailable" | |
| T22 | Partial | Unit, browser | `packages/report/test/report.unit.test.ts`: "empty run: every total is 0 and the empty state is explicit", "all-clear run", "partial run is flagged, uses the last event time and the max elapsedMs". `dashboard.spec.ts`: tests 8, 12 and 13, at desktop and mobile widths | The accessibility test checks labels only. |
| T23 | Covered | Fixture, unit | `drills.recovery.test.ts`: "report: writes the report again, with the totals a fresh regeneration gives (T23)". `report.unit.test.ts`: "T23: totals in md and html equal the JSON totals exactly", "T23: evidence paths and digests in md and html equal the JSON evidence exactly" | |
| T24 | Covered | Fixture, unit | `packages/agents/test/omega.unit.test.ts`: "is unavailable and non-qualifying for an API model without a key". `packages/agents/test/guarded.unit.test.ts`: "does not call the model when the budget is exhausted". `coordinator.unit.test.ts`: "uses the model for the first call, then falls back with budget-exhausted and stays non-qualifying", "disqualifies the run once when a scout/examiner/maintainer decision falls back to policy" | |
| T25 | Covered | Real run | `run_20261222T173353Z_8d1471` on `8adfbcd`: 6.25 hours, 76 cases, 404 lab executions, 156 model decisions with no fallback, no controller crash or resume, longest gap in agent work 9.8 minutes. `npm run verify:evidence -- --run run_20261222T173353Z_8d1471 --expect overnight` passed | Eight cases were blocked by D-032, and six executions of two H1 cases had a miscounted second stop. It was fixed after the run. Code quality is unverified. The evidence is in `evidence/overnight`, local, not published yet. |
| T26 | Pending | | | A second clean directory, set up from the README only, that reproduces the fault, inspects the repair and runs the recovery drill. No such result is recorded. |

## Defects behind these rows

The audit found defects D-012 to D-017 and D-021 to D-024 behind many of the partial rows. They are all fixed, and so are D-019 (`6a494df`) and D-026 (`f5cf3bd`). The [defect register](defects.md) has the commits and retests.

D-032 was found in the six-hour run and fixed after it, in `ce14377`. With concurrent duplicate delivery and two stops, a worker the lab had already stopped could trigger a second barrier hold. That blocked 8 of 76 cases at H0, H2, H3 and H4. In six executions of two H1 cases, it stopped the new worker before it reached the hook and still counted the stop. Those six failures are real, and no candidate replay was affected. After the fix, the combination passed 35 of 35 executions on the real lab across H0 to H4. This closes the gap for the lab test only. The six-hour run has no result for the combination as planned.

These are still open:

- D-018 (P2): a pending quality gate is checked once and not again on resume (T18).
- D-034 (P2): a correct patch that charges once reaches H1 only once, so an H1 case with two interruptions ends inconclusive and the patch goes to a person (T09). This is safe but too strict.

## Real-lab tests still needed

The six-hour run gives new evidence for T03, T04 and T05. Patches passed independent replay for findings at every hook from H0 to H4, including a lost provider response at H1, and with both kinds of duplicate delivery. These were 16 different patches. No single patch was replayed independently at all five hooks, so the three rows stay partial until someone audits them against this run.

These tests have not been done:

1. Run one repaired candidate through H0 to H4, both duplicate-delivery patterns and the lost provider response (T03, T04, T05).
2. Replay a candidate that deduplicates by customer and amount through the coordinator on the real lab, and confirm that it is rejected (T06).
3. Make the target's API unreachable during submission, and confirm that the case ends inconclusive (T10).
4. Repeat the recovery drills on the current code (T13). One is running, and its place is in the T13 row.
