# Acceptance matrix

This maps T01 to T26 from section 10.2 of the PRD to the tests that prove them. It was audited on 22 December 2026 against commit `138c7f6` and updated for `45171af`, plus the tests added on `audit/acceptance`. Each status comes from reading the test body, not its name.

Covered means the tests check the whole row. Partial means part of the row has no proof, or a known defect breaks it. Pending means the evidence comes from work outside this audit. No row is entirely without a test.

The evidence kinds are:

- Unit: in-process code with test doubles.
- Fixture: the real coordinator or CLI with a fixture lab or a fake Tirion. Some of these start and kill real processes.
- Real services: the lab with real Postgres, Redis, provider and worker processes.
- Browser: Playwright against the fixture server.

For this audit only the unit project was run. The integration, recovery and browser tests were read, but not run again. IDs such as D-017 refer to [the defect register](defects.md).

| ID | Status | Evidence | Proof | What is missing |
| --- | --- | --- | --- | --- |
| T01 | Partial | Fixture | `apps/runner/test/cli.unit.test.ts`: "reports capabilities and environment presence, never values", "exits 2 on usage and configuration errors" | An installation from a fresh checkout. T26 will show it. |
| T02 | Covered | Real services | `packages/lab/test/lab-hooks.integration.test.ts`: "one charge, one order and one receipt, correctly linked" | |
| T03 | Partial | Real services | `lab-hooks.integration.test.ts`: "H0 before charge: the retried job finishes normally", "H1/H2/H3/H4: detects the expected baseline duplicate effects" | A repaired candidate that passes at every hook. |
| T04 | Partial | Real services, unit | `packages/lab/test/lab-cases.integration.test.ts`: "detects the expected baseline second charge after the lost response". `examples/checkout/test/provider-ledger.unit.test.ts`: "same key and identical body is replayed" | A repaired candidate that recovers with one charge and the original reference. |
| T05 | Partial | Real services | `lab-cases.integration.test.ts`: "duplicate-sequential" and "duplicate-concurrent", each ending "two queue messages for one logical order are observed and the baseline duplicate effects detected" | A repaired candidate with one fulfilment under both patterns. |
| T06 | Partial | Real services, fixture, unit | `lab-cases.integration.test.ts`: "both purchases complete under the no-fault control", "a customer-and-amount deduplication patch is rejected because order B is lost". `apps/runner/test/acceptance.unit.test.ts`: "a candidate that breaks a normal run is not accepted even when the replay passes" | D-017: the pipeline can replay a candidate without the second order, so such a patch can reach review. |
| T07 | Covered | Real services, unit | `lab-cases.integration.test.ts`: "is rejected explicitly and the original input stays unchanged" (amount). `examples/checkout/test/order-conflict.unit.test.ts`: "a different currency is an explicit conflict, and nothing is stored or enqueued" | Currency is proved with a database double only. |
| T08 | Covered | Real services | `lab-cases.integration.test.ts`: "a declined order has no successful charge, order or receipt; invalid input is rejected and not persisted" | |
| T09 | Covered | Real services | `lab-cases.integration.test.ts`: "two interruptions recover within the bounded stall limit and the baseline duplicates are counted", "three interruptions exceed maxStalledCount: the job ends failed (no infinite retries) and the verdict is honest" | |
| T10 | Partial | Real services | `lab-cases.integration.test.ts`: "a short Redis pause is retried and the case still reaches the true verdict", and the tests ending "going away mid-case gives an inconclusive verdict with evidence preserved, never a pass" | D-022: a failed order submission is judged as a defect in the target. The fix and its unit tests are on `fix/lab-verdict`. |
| T11 | Covered | Real services | `lab-cases.integration.test.ts`: "use separate ledgers and datasets and never see each other's events" | |
| T12 | Covered | Real services, fixture | `lab-cases.integration.test.ts`: "a hook that is never reached makes the case inconclusive", "a worker that cannot start blocks the control instead of producing a diagnosis". `acceptance.unit.test.ts`: "an exercise that ends inconclusive/blocked opens no finding and starts no repair". `apps/runner/test/coordinator.unit.test.ts`: "blocks every case and never repairs when the no-fault control is broken" | |
| T13 | Partial | Fixture, process kill | `apps/runner/test/process-kill.recovery.test.ts`: "kills the controller with a case active and resumes without repeating completed work". `handoff-resume.recovery.test.ts`: "finishes the run from the Scout checkpoint without asking the model again" | D-015 and D-021: resuming after a failed step, as opposed to a killed process, can drop a case or hang. |
| T14 | Covered | Fixture, unit | `apps/runner/test/state-recovery.recovery.test.ts`: "falls back to the previous generation and the journal, and completes", "refuses with exit 5 and preserves the run when every generation is corrupt", "refuses when the manifest it points at has another digest" | |
| T15 | Covered | Fixture, unit | `state-recovery.recovery.test.ts`: "exits 4 while the holder is alive, takes over when it dies and rejects the old generation". `packages/state/test/lease.unit.test.ts`: "rejects a second live owner, then hands over after expiry with a new generation" | |
| T16 | Partial | Fixture | `packages/repair/test/repair.unit.test.ts`: "T16: a refusal is rejected with its outcome kept, and nothing is committed or tested", "T16: a Tirion timeout (exit 143) keeps the partial edit as evidence and never commits it", "exit75 on attempt 1 is rejected and retryable; the partial diff is kept and the worktree reset", "malformed output is rejected even with exit 0" | D-014: the runner reports a failed Tirion call as completed. |
| T17 | Partial | Fixture, unit | `repair.unit.test.ts`: "protected edit is rejected with a protected violation and the worktree is removed", "mode retries is rejected for retries-disabled". `packages/repair/test/policy.unit.test.ts` covers dropped jobs and weakened assertions | D-012 and D-013 let unchecked code past the policy. The fixes and `packages/repair/test/integrity.unit.test.ts` are on `fix/repair-integrity`. The row is covered once that branch is merged. |
| T18 | Partial | Fixture, unit | `coordinator.unit.test.ts`: "treats gate evidence for another revision as stale, never passed", "never makes a third repair attempt: a failing gate gives attempt 2, then needs_human". `acceptance.unit.test.ts`: "a pending/unavailable/stale/unverified gate stays visible and is never approval". `packages/repair/test/sonar.unit.test.ts`: "never certifies a different revision: analyses for another SHA are stale" | D-018: a pending gate is not checked again. The real SonarQube Cloud gate is unverified because there is no token. |
| T19 | Covered | Fixture, unit | `apps/runner/test/drills.recovery.test.ts`: "pr-create: finds the pull request by its head branch and does not open another (T19)". `packages/repair/test/pr.unit.test.ts`: "T19: a crash after remote creation and before the local write does not create a duplicate" | |
| T20 | Covered | Unit, browser | `packages/lab/test/manifest.unit.test.ts`: "T20: rejects a src symlink that points outside the repo". `packages/contracts/test/contracts.unit.test.ts`: "manifest validation (T20)". `apps/runner/test/http.unit.test.ts`: "serves artifacts as plain text and keeps them inside the run directory". `tests/e2e/dashboard.spec.ts`: "11. hostile event text is rendered as text, never as markup" | |
| T21 | Covered | Unit, browser | `http.unit.test.ts`: "streams events and resumes from Last-Event-ID or after without gaps or duplicates". `dashboard.spec.ts`: "6. the feed reconnects without gaps or duplicates", "7. falls back to polling when the stream is unavailable" | |
| T22 | Partial | Unit, browser | `packages/report/test/report.unit.test.ts`: "empty run: every total is 0 and the empty state is explicit", "all-clear run", "partial run is flagged, uses the last event time and the max elapsedMs". `dashboard.spec.ts`: tests 8, 12 and 13, at desktop and mobile widths | D-016: a run in which every case was blocked says it found no defects. D-024: a repair that passed on its second attempt is not counted. The accessibility test checks labels only. |
| T23 | Covered | Fixture, unit | `drills.recovery.test.ts`: "report: writes the report again, with the totals a fresh regeneration gives (T23)". `report.unit.test.ts`: "T23: totals in md and html equal the JSON totals exactly", "T23: evidence paths and digests in md and html equal the JSON evidence exactly" | D-023 can stop the report being written at all. |
| T24 | Covered | Fixture, unit | `packages/agents/test/omega.unit.test.ts`: "is unavailable and non-qualifying for an API model without a key". `packages/agents/test/guarded.unit.test.ts`: "does not call the model when the budget is exhausted". `coordinator.unit.test.ts`: "uses the model for the first call, then falls back with budget-exhausted and stays non-qualifying", "disqualifies the run once when a scout/examiner/maintainer decision falls back to policy" | |
| T25 | Pending | | | Handled outside this audit. |
| T26 | Pending | | | Handled outside this audit. |

## Defects behind the partial rows

These were open on `45171af`. All except D-024 were reproduced in the audit with unit or fixture tests, not against the real lab. D-024 comes from the register and was not checked here.

- D-012, D-013: code that the policy had not checked could enter the commit or the replay. The fix is on `fix/repair-integrity`.
- D-014: a Tirion call that failed is recorded as `repair.completed` with status ok.
- D-015: after a step throws, resume skips that step, leaves its case in `control` and marks the run completed.
- D-016: the report headline does not mention blocked cases.
- D-017: the candidate replay uses the inputs of the first reproduction case. If the Scout left out the second matching order, the replay never tests it. With a simulated lab, a candidate that loses that order reached `ready_for_review`. The diff policy looks for this kind of patch, but it accepted three of the six variants tried.
- D-018: a pending gate is checked once and not again in the same run.
- D-021: after a step throws and leaves a repair in `editing`, resume had not finished after 60 seconds.
- D-022: an order submission that gets no HTTP answer produces the verdict `fail`. The fix is on `fix/lab-verdict`.
- D-023: a rejected candidate with a 500-character limitation makes the report builder throw.
- D-024: a repair that passes on its second attempt is not counted as verified.

## Real-lab tests still needed

These need the full lab, so they were left until the machine is free:

1. Run one repaired candidate through H0 to H4, both duplicate-delivery patterns and the lost provider response (T03, T04, T05).
2. Replay a candidate that deduplicates by customer and amount through the coordinator, and confirm that it is rejected (T06).
3. Make the target's API unreachable during submission, and confirm that the case ends inconclusive (T10).
