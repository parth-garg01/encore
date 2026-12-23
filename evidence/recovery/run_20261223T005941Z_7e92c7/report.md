# Encore morning report · checkout · run\_20261223T005941Z\_7e92c7

Encore finished 4 of 4 planned cases and found 3 distinct defects (9 failed attempts); no repair is ready for review.

### Totals

| Metric | Value |
| --- | --- |
| casesPlanned | 4 |
| casesFinished | 4 |
| casesReproduced | 3 |
| casesPassed | 1 |
| casesInconclusive | 0 |
| casesBlocked | 0 |
| failedAttempts | 9 |
| distinctFindings | 3 |
| verifiedRepairs | 0 |
| rejectedRepairs | 0 |
| unresolvedFailures | 3 |
| modelCalls | 0 |
| checkpoints | 28 |
| resumes | 1 |
| reusedOperations | 0 |

## What changed overnight

- Run ID: `run_20261223T005941Z_7e92c7`
- Started: 2026-12-23T00:59:41.300Z (2026-12-23 06:29 IST)
- Ended: 2026-12-23T01:04:16.820Z (2026-12-23 06:34 IST)
- Duration: 0h 4m 35s
- Source SHA: `a27e1400bba9c6508199d7b394ae1080b177232e`
- Model profile: policy
- Qualifying run: no
- Cases finished: 4 of 4 planned
- Distinct findings: 3
- Failed attempts: 9

## What broke

### Finding fnd\_20261223T005952Z\_044d92

- Summary: Case case\_20261223T005941Z\_43ef74 (H2, single) verdict reproduced. A: 2 charge(s), 1 order(s), 1 receipt(s); B: 1 charge(s), 1 order(s), 1 receipt(s); C: 1 charge(s), 1 order(s), 1 receipt(s).
- Status: repair-proposed
- Hook: H2 (After response, before order commit: charge exists and order is missing)
- Violated invariants: no-orphan-effects, one-charge-per-order
- Measured: 3 reproductions across 1 case; control run pass.
- Reproduction cases: case\_20261223T005941Z\_43ef74
- Replay command: `node apps/runner/src/cli.ts replay --run run_20261223T005941Z_7e92c7 --case case_20261223T005941Z_43ef74 --revision baseline`
- Hypothetical impact: Order A charged 2 times

### Finding fnd\_20261223T010016Z\_32ed6c

- Summary: Case case\_20261223T005941Z\_d2cf74 (H2, duplicate-sequential) verdict reproduced. A: 3 charge(s), 2 order(s), 2 receipt(s); B: 2 charge(s), 2 order(s), 2 receipt(s); C: 2 charge(s), 2 order(s), 2 receipt(s).
- Status: repair-proposed
- Hook: H2 (After response, before order commit: charge exists and order is missing)
- Violated invariants: no-orphan-effects, one-charge-per-order, one-order-per-order, one-receipt-per-order
- Measured: 3 reproductions across 1 case; control run pass.
- Reproduction cases: case\_20261223T005941Z\_d2cf74
- Replay command: `node apps/runner/src/cli.ts replay --run run_20261223T005941Z_7e92c7 --case case_20261223T005941Z_d2cf74 --revision baseline`
- Hypothetical impact: Order A charged 3 times; Order B charged 2 times

### Finding fnd\_20261223T010202Z\_eac323

- Summary: Case case\_20261223T005942Z\_095a72 (H2, duplicate-concurrent) verdict reproduced. A: 4 charge(s), 3 order(s), 3 receipt(s); B: 2 charge(s), 2 order(s), 2 receipt(s); C: 2 charge(s), 2 order(s), 2 receipt(s).
- Status: repair-proposed
- Hook: H2 (After response, before order commit: charge exists and order is missing)
- Violated invariants: no-orphan-effects, one-charge-per-order, one-order-per-order, one-receipt-per-order
- Measured: 3 reproductions across 1 case; control run pass.
- Reproduction cases: case\_20261223T005942Z\_095a72
- Replay command: `node apps/runner/src/cli.ts replay --run run_20261223T005941Z_7e92c7 --case case_20261223T005942Z_095a72 --revision baseline`
- Hypothetical impact: Order A charged 4 times; Order B charged 2 times

## What was repaired

### Candidate cand\_20261223T005953Z\_8f4d38

- State: quality\_pending · attempt 1 · finding fnd\_20261223T005952Z\_044d92
- Branch: `encore/repair/fnd_20261223T005952Z_044d92/a1`
- Candidate SHA: `30b520cf91912cf90fea1b754aacb8c0466be31e`
- Regression test: `test/regression/idempotent-checkout.test.ts` · baseline: fails (expected) · candidate: passes
- Changed files: examples/checkout/src/orders.ts, examples/checkout/src/payments.ts, examples/checkout/src/receipts.ts, examples/checkout/test/regression/idempotent-checkout.test.ts
- Lines changed: 71
- Patch: `repairs/cand_20261223T005953Z_8f4d38/patch.diff`
- Verification: case\_20261223T005941Z\_43ef74 pass, case\_20261223T005941Z\_d2cf74 pass, case\_20261223T005941Z\_43ef74 pass
- Quality gate: **unavailable** (unavailable) · no quality gate checker is configured

### Candidate cand\_20261223T010153Z\_948334

- State: quality\_pending · attempt 1 · finding fnd\_20261223T010016Z\_32ed6c
- Branch: `encore/repair/fnd_20261223T010016Z_32ed6c/a1`
- Candidate SHA: `15bead299958c7758fbb69e5d3c46cecf16aa49b`
- Regression test: `test/regression/equal-value-orders.test.ts` · baseline: fails (expected) · candidate: passes
- Changed files: examples/checkout/src/orders.ts, examples/checkout/src/payments.ts, examples/checkout/src/receipts.ts, examples/checkout/test/regression/equal-value-orders.test.ts
- Lines changed: 62
- Patch: `repairs/cand_20261223T010153Z_948334/patch.diff`
- Verification: case\_20261223T005941Z\_d2cf74 pass, case\_20261223T005941Z\_43ef74 pass, case\_20261223T005942Z\_095a72 pass, case\_20261223T005941Z\_d2cf74 pass
- Quality gate: **unavailable** (unavailable) · no quality gate checker is configured

### Candidate cand\_20261223T010302Z\_f1b936

- State: quality\_pending · attempt 1 · finding fnd\_20261223T010202Z\_eac323
- Branch: `encore/repair/fnd_20261223T010202Z_eac323/a1`
- Candidate SHA: `ac513676f520597ffe3f6f2ff127cb5c5037b5db`
- Regression test: `test/regression/idempotent-checkout.test.ts` · baseline: fails (expected) · candidate: passes
- Changed files: examples/checkout/src/orders.ts, examples/checkout/src/payments.ts, examples/checkout/src/receipts.ts, examples/checkout/test/regression/idempotent-checkout.test.ts
- Lines changed: 72
- Patch: `repairs/cand_20261223T010302Z_f1b936/patch.diff`
- Verification: case\_20261223T005942Z\_095a72 pass, case\_20261223T005941Z\_43ef74 pass, case\_20261223T005941Z\_d2cf74 pass, case\_20261223T005942Z\_095a72 pass
- Quality gate: **unavailable** (unavailable) · no quality gate checker is configured

## What needs you

### Next actions

- Enable gate: Configure the Sonar gate.
- Enable model: Use --model claude-code:&lt;model&gt; or &lt;vendor&gt;:&lt;model&gt; for a qualifying run.
- Quality gate for cand\_20261223T005953Z\_8f4d38 is unavailable: do not treat it as approved.
- Quality gate for cand\_20261223T010153Z\_948334 is unavailable: do not treat it as approved.
- Quality gate for cand\_20261223T010302Z\_f1b936 is unavailable: do not treat it as approved.

### Capabilities that are not ready

- **gate** is unavailable: no quality gate checker; gate evidence is unavailable Fix: Configure the Sonar gate.
- **model** is degraded: Policy profile: role decisions are deterministic, not model-made. Runs are non-qualifying. Fix: Use --model claude-code:&lt;model&gt; or &lt;vendor&gt;:&lt;model&gt; for a qualifying run.

## How Encore recovered

- Checkpoints: 28
- Resumes: 1
- Reused operations: 0
- Model calls: 0

**Encore resumed 1 time after an interruption**, reusing 0 recorded operations instead of repeating them.

## Evidence and credits

### Evidence

| Label | Path | Digest |
| --- | --- | --- |
| Event log | `events.jsonl` | none |
| Run manifest | `manifest.json` | none |
| Finding fnd\_20261223T005952Z\_044d92 evidence | `cases/case_20261223T005941Z_43ef74/evidence.json` | none |
| Finding fnd\_20261223T010016Z\_32ed6c evidence | `cases/case_20261223T005941Z_d2cf74/evidence.json` | none |
| Finding fnd\_20261223T010202Z\_eac323 evidence | `cases/case_20261223T005942Z_095a72/evidence.json` | none |
| Patch for cand\_20261223T005953Z\_8f4d38 | `repairs/cand_20261223T005953Z_8f4d38/patch.diff` | `sha256:62f89974906f309728dc4a21204c5ac2bd66e4df8ca2784e39ccfe362014d4c0` |
| Patch for cand\_20261223T010153Z\_948334 | `repairs/cand_20261223T010153Z_948334/patch.diff` | `sha256:606ba1c9da97e8e3581ca8661e1f8b65118e8c72e856fd348fb843318f990cb1` |
| Patch for cand\_20261223T010302Z\_f1b936 | `repairs/cand_20261223T010302Z_f1b936/patch.diff` | `sha256:9c4dd67bfb64ec2b0a05ea490ad82a5ce00346508c8dbfab100c3ab3b90951b5` |

### Credits

Built for WeMakeDevs Night Shift with Sonar's Tirion and SonarQube Cloud, and Future AGI's Omega. Sonar and Future AGI sponsor the hackathon.

Text attribution only; this does not imply endorsement by Sonar, Future AGI or WeMakeDevs.

- Night Shift event: [https://www.wemakedevs.org/hackathons/nightshift](https://www.wemakedevs.org/hackathons/nightshift)
- Tirion: [https://www.tirioncode.com](https://www.tirioncode.com)
- Omega: [https://github.com/future-agi/omega](https://github.com/future-agi/omega)
