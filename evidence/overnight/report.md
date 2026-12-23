# Encore morning report · checkout · run\_20261222T173353Z\_8d1471

Encore finished 76 of 76 planned cases and found 16 distinct defects (192 failed attempts); no repair is ready for review.

### Totals

| Metric | Value |
| --- | --- |
| casesPlanned | 76 |
| casesFinished | 76 |
| casesReproduced | 62 |
| casesPassed | 4 |
| casesInconclusive | 2 |
| casesBlocked | 8 |
| failedAttempts | 192 |
| distinctFindings | 16 |
| verifiedRepairs | 0 |
| rejectedRepairs | 0 |
| unresolvedFailures | 16 |
| modelCalls | 156 |
| checkpoints | 464 |
| resumes | 0 |
| reusedOperations | 0 |

## What changed overnight

- Run ID: `run_20261222T173353Z_8d1471`
- Started: 2026-12-22T17:33:53.223Z (2026-12-22 23:03 IST)
- Ended: 2026-12-22T23:48:53.269Z (2026-12-23 05:18 IST)
- Duration: 6h 15m 0s
- Source SHA: `8adfbcd0a8e6fadb2a4050b189bc4bbfd0568d58`
- Model profile: claude-code:claude-sonnet-5-5
- Qualifying run: yes
- Cases finished: 76 of 76 planned
- Distinct findings: 16
- Failed attempts: 192

## What broke

### Finding fnd\_20261222T173412Z\_0f7119

- Summary: Verdict: reproduced under a duplicate-concurrent delivery pattern. Order A shows 4 charges, 2 orders and 2 receipts; orders B and C each show 2 charges, 2 orders and 2 receipts. Every input was processed twice, with A charged four times. Violated invariants: no-orphan-effects, one-charge-per-order, one-order-per-order, one-receipt-per-order.
- Status: repair-proposed
- Hook: H1 (After provider commit, before response: provider committed, worker has no response)
- Violated invariants: no-orphan-effects, one-charge-per-order, one-order-per-order, one-receipt-per-order
- Measured: 3 reproductions across 5 cases; control run pass.
- Reproduction cases: case\_20261222T173353Z\_8e641e, case\_20261222T193359Z\_d858e9, case\_20261222T202400Z\_fdb831, case\_20261222T212353Z\_c74c38, case\_20261222T224403Z\_9f2bcc
- Replay command: `node apps/runner/src/cli.ts replay --run run_20261222T173353Z_8d1471 --case case_20261222T173353Z_8e641e --revision baseline`
- Hypothetical impact: Customers are double-charged on every order, and order A four times, with duplicate orders and receipts, causing refunds, support load and potential chargebacks.

### Finding fnd\_20261222T173428Z\_e08f3b

- Summary: Verdict: reproduced. Under duplicate-sequential delivery, order A produced 3 charges, 2 orders and 2 receipts; order C produced 2 charges, 2 orders and 2 receipts. Each order should have exactly 1 charge, 1 order and 1 receipt. Violated invariants: no-orphan-effects, one-charge-per-order, one-order-per-order, one-receipt-per-order. Order A shows an extra charge beyond its duplicated order and receipt, which suggests an orphan effect.
- Status: repair-proposed
- Hook: H2 (After response, before order commit: charge exists and order is missing)
- Violated invariants: no-orphan-effects, one-charge-per-order, one-order-per-order, one-receipt-per-order
- Measured: 3 reproductions across 5 cases; control run pass.
- Reproduction cases: case\_20261222T173357Z\_11f29a, case\_20261222T192353Z\_1a455d, case\_20261222T204402Z\_222086, case\_20261222T211353Z\_67186f, case\_20261222T225403Z\_219a99
- Replay command: `node apps/runner/src/cli.ts replay --run run_20261222T173353Z_8d1471 --case case_20261222T173357Z_11f29a --revision baseline`
- Hypothetical impact: Customers are double or triple charged and receive duplicate orders and receipts, which risks refunds, chargebacks, fulfilment errors and loss of customer trust.

### Finding fnd\_20261222T174408Z\_9f00b1

- Summary: Verdict: reproduced. Order A shows 3 charges, 3 orders and 2 receipts for a single logical order. Order C shows 2 charges, 2 orders and 2 receipts. Delivery pattern was duplicate-sequential, so the same request was delivered more than once in sequence. Violated invariants: one-charge-per-order, one-order-per-order, one-receipt-per-order.
- Status: repair-proposed
- Hook: H3 (After order commit, before receipt: order exists and no receipt delivered)
- Violated invariants: one-charge-per-order, one-order-per-order, one-receipt-per-order
- Measured: 3 reproductions across 5 cases; control run pass.
- Reproduction cases: case\_20261222T174353Z\_f14b5b, case\_20261222T192400Z\_e8459b, case\_20261222T205353Z\_6def8c, case\_20261222T210400Z\_a66f70, case\_20261222T232400Z\_428fe9
- Replay command: `node apps/runner/src/cli.ts replay --run run_20261222T173353Z_8d1471 --case case_20261222T174353Z_f14b5b --revision baseline`
- Hypothetical impact: Customers are charged multiple times and get duplicate orders for one purchase, causing refunds, support load, chargeback risk and loss of trust. Missing receipts on A also complicate reconciliation.

### Finding fnd\_20261222T175413Z\_006b4b

- Summary: Verdict: reproduced. Duplicate-sequential delivery (hook H4) caused repeated processing. Order A has 3 charges, 3 orders and 3 receipts; order C has 2 charges, 2 orders and 2 receipts. Each order should have exactly one of each, so the one-charge-per-order, one-order-per-order and one-receipt-per-order invariants are all violated.
- Status: repair-proposed
- Hook: H4 (After receipt, before queue completion: all effects exist, job may be delivered again)
- Violated invariants: one-charge-per-order, one-order-per-order, one-receipt-per-order
- Measured: 3 reproductions across 5 cases; control run pass.
- Reproduction cases: case\_20261222T175357Z\_e43c29, case\_20261222T191353Z\_9aad21, case\_20261222T203405Z\_d915e9, case\_20261222T211401Z\_3c728b, case\_20261222T231401Z\_bcba23
- Replay command: `node apps/runner/src/cli.ts replay --run run_20261222T173353Z_8d1471 --case case_20261222T175357Z_e43c29 --revision baseline`
- Hypothetical impact: Customers are charged multiple times for a single order and receive duplicate receipts, causing overbilling, refund and chargeback costs, and loss of customer trust.

### Finding fnd\_20261222T180409Z\_9c997e

- Summary: Verdict reproduced under a duplicate-concurrent delivery pattern. Order A shows 4 charges, 3 orders and 3 receipts; order B shows 2 charges, 2 orders and 2 receipts; order C shows 2 charges, 2 orders and 2 receipts. Every order was processed more than once, violating no-orphan-effects, one-charge-per-order, one-order-per-order and one-receipt-per-order. Order A is the worst case, with a charge that has no matching order or receipt (orphan effect).
- Status: repair-proposed
- Hook: H2 (After response, before order commit: charge exists and order is missing)
- Violated invariants: no-orphan-effects, one-charge-per-order, one-order-per-order, one-receipt-per-order
- Measured: 3 reproductions across 3 cases; control run pass.
- Reproduction cases: case\_20261222T180353Z\_342419, case\_20261222T202353Z\_8b25b8, case\_20261222T230353Z\_5b10f5
- Replay command: `node apps/runner/src/cli.ts replay --run run_20261222T173353Z_8d1471 --case case_20261222T180353Z_342419 --revision baseline`
- Hypothetical impact: Customers are being double-charged and receive duplicate orders and receipts, which leads to refunds, support load and possible chargebacks, and may cause duplicate fulfillment.

### Finding fnd\_20261222T180427Z\_f3e8cb

- Summary: Verdict: reproduced under a duplicate-concurrent delivery pattern (hook H3). Order A: 4 charges, 4 orders, 3 receipts, so it was charged and created four times with one receipt missing. Order B: 2 charges, 2 orders, 2 receipts. Order C: 2 charges, 2 orders, 2 receipts. Violated invariants: one-charge-per-order, one-order-per-order, one-receipt-per-order. Every order was processed more than once.
- Status: repair-proposed
- Hook: H3 (After order commit, before receipt: order exists and no receipt delivered)
- Violated invariants: one-charge-per-order, one-order-per-order, one-receipt-per-order
- Measured: 3 reproductions across 3 cases; control run pass.
- Reproduction cases: case\_20261222T180357Z\_e500fe, case\_20261222T201401Z\_ec96e2, case\_20261222T225353Z\_88edce
- Replay command: `node apps/runner/src/cli.ts replay --run run_20261222T173353Z_8d1471 --case case_20261222T180357Z_e500fe --revision baseline`
- Hypothetical impact: Customers are charged multiple times for a single order and get duplicate orders, which risks refunds, chargebacks, support load and lost trust.

### Finding fnd\_20261222T181409Z\_c9feaa

- Summary: Verdict: reproduced. Duplicate-sequential delivery under hook H1 violated no-orphan-effects, one-charge-per-order, one-order-per-order and one-receipt-per-order. Order A: 3 charges, 2 orders, 2 receipts. Order B: 2 charges, 2 orders, 2 receipts. Order C: 2 charges, 2 orders, 2 receipts. Every order was processed twice, and A was charged a third time with no matching order or receipt, which is an orphan charge.
- Status: repair-proposed
- Hook: H1 (After provider commit, before response: provider committed, worker has no response)
- Violated invariants: no-orphan-effects, one-charge-per-order, one-order-per-order, one-receipt-per-order
- Measured: 3 reproductions across 5 cases; control run pass.
- Reproduction cases: case\_20261222T181353Z\_2db488, case\_20261222T190400Z\_2523d0, case\_20261222T210353Z\_57afe3, case\_20261222T213353Z\_8df6d9, case\_20261222T233400Z\_9cc5c1
- Replay command: `node apps/runner/src/cli.ts replay --run run_20261222T173353Z_8d1471 --case case_20261222T181353Z_2db488 --revision baseline`
- Hypothetical impact: Customers are double-charged and receive duplicate orders and receipts, and some are charged with no order, which leads to refunds, support load and possible chargebacks.

### Finding fnd\_20261222T181427Z\_5e2d89

- Summary: Verdict: reproduced under a duplicate-concurrent delivery pattern. Order A shows 3 charges, 2 orders and 2 receipts; order C shows 2 charges, 2 orders and 2 receipts. Each order should have exactly one charge, one order record and one receipt. Violated invariants: no-orphan-effects, one-charge-per-order, one-order-per-order, one-receipt-per-order. Both orders are affected.
- Status: repair-proposed
- Hook: H0 (Before charge: accepted job with no charge)
- Violated invariants: no-orphan-effects, one-charge-per-order, one-order-per-order, one-receipt-per-order
- Measured: 3 reproductions across 3 cases; control run pass.
- Reproduction cases: case\_20261222T181358Z\_226d6d, case\_20261222T203353Z\_857ef2, case\_20261222T230400Z\_787929
- Replay command: `node apps/runner/src/cli.ts replay --run run_20261222T173353Z_8d1471 --case case_20261222T181358Z_226d6d --revision baseline`
- Hypothetical impact: Customers are double-charged (order A three times), and duplicate orders and receipts are created. This risks refunds, chargebacks and support load, and it corrupts order records.

### Finding fnd\_20261222T182412Z\_f845d7

- Summary: Verdict: reproduced; violated invariants are no-orphan-effects and one-charge-per-order. Order A has 2 charges against 1 order and 1 receipt (duplicate charge). Orders B, C and E each show 1 charge, 1 order and 1 receipt, which is consistent. Order D has 1 charge but 0 orders and 0 receipts, so it is an orphan charge. Delivery pattern was single, so the duplicate on A is not explained by repeated message delivery.
- Status: repair-proposed
- Hook: H1 (After provider commit, before response: provider committed, worker has no response)
- Violated invariants: no-orphan-effects, one-charge-per-order
- Measured: 3 reproductions across 5 cases; control run pass.
- Reproduction cases: case\_20261222T182353Z\_26936a, case\_20261222T195359Z\_b714eb, case\_20261222T204353Z\_380dac, case\_20261222T222401Z\_af223c, case\_20261222T233353Z\_75e4fc
- Replay command: `node apps/runner/src/cli.ts replay --run run_20261222T173353Z_8d1471 --case case_20261222T182353Z_26936a --revision baseline`
- Hypothetical impact: Customers can be charged twice (A) or charged with no order or receipt (D), causing refunds, support load and possible chargebacks.

### Finding fnd\_20261222T182429Z\_e3beb7

- Summary: Case reproduced with duplicate-sequential delivery. Both orders A and C show 2 charges, 2 orders and 2 receipts each, where exactly 1 of each is expected. All three invariants were violated: one-charge-per-order, one-order-per-order, one-receipt-per-order.
- Status: repair-proposed
- Hook: H0 (Before charge: accepted job with no charge)
- Violated invariants: one-charge-per-order, one-order-per-order, one-receipt-per-order
- Measured: 3 reproductions across 5 cases; control run pass.
- Reproduction cases: case\_20261222T182359Z\_6eb8db, case\_20261222T191359Z\_15251c, case\_20261222T205401Z\_cdd04f, case\_20261222T213402Z\_0e4094, case\_20261222T234402Z\_7e6e03
- Replay command: `node apps/runner/src/cli.ts replay --run run_20261222T173353Z_8d1471 --case case_20261222T182359Z_6eb8db --revision baseline`
- Hypothetical impact: Customers are double-charged and receive duplicate orders and receipts, which risks refunds, chargebacks, support load and loss of customer trust.

### Finding fnd\_20261222T183410Z\_b6b747

- Summary: Case reproduced with a single-delivery pattern. Order A shows 2 charges against 1 order and 1 receipt, violating one-charge-per-order. Order C is consistent: 1 charge, 1 order, 1 receipt. The extra charge on A has no matching order or receipt, violating no-orphan-effects.
- Status: repair-proposed
- Hook: H2 (After response, before order commit: charge exists and order is missing)
- Violated invariants: no-orphan-effects, one-charge-per-order
- Measured: 3 reproductions across 5 cases; control run pass.
- Reproduction cases: case\_20261222T183353Z\_2573a7, case\_20261222T193353Z\_d8c137, case\_20261222T215401Z\_2b0382, case\_20261222T221353Z\_6f9bac, case\_20261222T234353Z\_8c8f7a
- Replay command: `node apps/runner/src/cli.ts replay --run run_20261222T173353Z_8d1471 --case case_20261222T183353Z_2573a7 --revision baseline`
- Hypothetical impact: A customer was charged twice for one order, with no receipt for the extra charge, which risks refunds, chargebacks and loss of customer trust.

### Finding fnd\_20261222T183423Z\_9d9666

- Summary: Verdict: reproduced. Order A shows 2 charges, 2 orders and 1 receipt, violating one-charge-per-order and one-order-per-order (duplicate processing of a single logical order). Order C is clean: 1 charge, 1 order, 1 receipt. Delivery pattern was single, so the duplication happened without redelivery from the sender.
- Status: repair-proposed
- Hook: H3 (After order commit, before receipt: order exists and no receipt delivered)
- Violated invariants: one-charge-per-order, one-order-per-order
- Measured: 3 reproductions across 5 cases; control run pass.
- Reproduction cases: case\_20261222T183359Z\_54c23c, case\_20261222T195353Z\_6d2bd9, case\_20261222T214401Z\_daedb3, case\_20261222T223401Z\_8b33d5, case\_20261222T232353Z\_df8704
- Replay command: `node apps/runner/src/cli.ts replay --run run_20261222T173353Z_8d1471 --case case_20261222T183359Z_54c23c --revision baseline`
- Hypothetical impact: Customers can be double-charged and get duplicate orders, which leads to refunds, support load, chargeback risk and loss of trust.

### Finding fnd\_20261222T184408Z\_eb38ab

- Summary: Verdict: reproduced. Order A shows 2 charges, 2 orders and 2 receipts, violating one-charge-per-order, one-order-per-order and one-receipt-per-order. Order C shows 1 charge, 1 order and 1 receipt, so it behaved correctly. Delivery pattern was single, meaning the duplication of A occurred without repeated delivery of the input.
- Status: repair-proposed
- Hook: H4 (After receipt, before queue completion: all effects exist, job may be delivered again)
- Violated invariants: one-charge-per-order, one-order-per-order, one-receipt-per-order
- Measured: 3 reproductions across 4 cases; control run pass.
- Reproduction cases: case\_20261222T184353Z\_5fbb7d, case\_20261222T200353Z\_b8f552, case\_20261222T220353Z\_7fcbc3, case\_20261222T221401Z\_60bacd
- Replay command: `node apps/runner/src/cli.ts replay --run run_20261222T173353Z_8d1471 --case case_20261222T184353Z_5fbb7d --revision baseline`
- Hypothetical impact: Customers can be double-charged and receive duplicate orders and receipts when an interruption occurs mid-processing, causing refunds, support load and loss of trust.

### Finding fnd\_20261222T185423Z\_14ee74

- Summary: Case reproduced under a duplicate-concurrent delivery pattern. Order A has 3 charges, 3 orders and 3 receipts (expected 1 each). Order B has 3 charges but only 2 orders and 2 receipts, so one charge is an orphan with no matching order or receipt. Orders C and E each have 2 charges, 2 orders and 2 receipts, so each was fully processed twice. Violated invariants: no-orphan-effects, one-charge-per-order, one-order-per-order, one-receipt-per-order.
- Status: repair-proposed
- Hook: H4 (After receipt, before queue completion: all effects exist, job may be delivered again)
- Violated invariants: no-orphan-effects, one-charge-per-order, one-order-per-order, one-receipt-per-order
- Measured: 3 reproductions across 2 cases; control run pass.
- Reproduction cases: case\_20261222T185353Z\_92b207, case\_20261222T224353Z\_51cf64
- Replay command: `node apps/runner/src/cli.ts replay --run run_20261222T173353Z_8d1471 --case case_20261222T185353Z_92b207 --revision baseline`
- Hypothetical impact: Customers are double or triple charged and receive duplicate orders and receipts, and orphan charges with no order cause refund liability and reconciliation work.

### Finding fnd\_20261222T201405Z\_f9b88b

- Summary: Case case\_20261222T201353Z\_d30d47 was reproduced with a single input order, A. The delivery pattern was duplicate-concurrent. Order A ended with 2 charges, 2 orders and 2 receipts, where exactly 1 of each is expected. All three invariants were violated: one-charge-per-order, one-order-per-order and one-receipt-per-order.
- Status: repair-proposed
- Hook: none
- Violated invariants: one-charge-per-order, one-order-per-order, one-receipt-per-order
- Measured: 3 reproductions across 1 case; control run pass.
- Reproduction cases: case\_20261222T201353Z\_d30d47
- Replay command: `node apps/runner/src/cli.ts replay --run run_20261222T173353Z_8d1471 --case case_20261222T201353Z_d30d47 --revision baseline`
- Hypothetical impact: Customers can be double-charged and receive duplicate orders and receipts for a single purchase, which leads to refunds, support load, chargeback risk and loss of trust.

### Finding fnd\_20261222T231417Z\_cf4c39

- Summary: Case case\_20261222T231353Z\_40b321 was reproduced. Order A was delivered as duplicate-concurrent requests and produced 3 charges, 3 orders and 3 receipts instead of one of each. All three invariants were violated: one-charge-per-order, one-order-per-order and one-receipt-per-order.
- Status: repair-proposed
- Hook: H4 (After receipt, before queue completion: all effects exist, job may be delivered again)
- Violated invariants: one-charge-per-order, one-order-per-order, one-receipt-per-order
- Measured: 3 reproductions across 1 case; control run pass.
- Reproduction cases: case\_20261222T231353Z\_40b321
- Replay command: `node apps/runner/src/cli.ts replay --run run_20261222T173353Z_8d1471 --case case_20261222T231353Z_40b321 --revision baseline`
- Hypothetical impact: Customers can be charged multiple times for a single order and receive duplicate orders and receipts, causing overbilling, refunds, fulfillment errors and loss of trust.

## What was repaired

### Candidate cand\_20261222T173412Z\_d7448e

- State: quality\_pending · attempt 1 · finding fnd\_20261222T173412Z\_0f7119
- Branch: `encore/repair/fnd_20261222T173412Z_0f7119/a1`
- Candidate SHA: `f8f928b5190e0862141275312ad51b1188b899cd`
- Regression test: `test/regression/idempotent-checkout.test.ts` · baseline: fails (expected) · candidate: passes
- Changed files: examples/checkout/src/orders.ts, examples/checkout/src/payments.ts, examples/checkout/src/receipts.ts, examples/checkout/src/worker.ts, examples/checkout/test/regression/idempotent-checkout.test.ts
- Lines changed: 91
- Patch: `repairs/cand_20261222T173412Z_d7448e/patch.diff`
- Verification: case\_20261222T173353Z\_8e641e pass, case\_20261222T173357Z\_11f29a pass, case\_20261222T173353Z\_8e641e pass
- Quality gate: **unavailable** (unavailable) · no quality gate checker is configured

### Candidate cand\_20261222T173558Z\_29b961

- State: quality\_pending · attempt 1 · finding fnd\_20261222T173428Z\_e08f3b
- Branch: `encore/repair/fnd_20261222T173428Z_e08f3b/a1`
- Candidate SHA: `007575b82c7794e6839e14aaa4f15a7cf80949ea`
- Regression test: `test/regression/retry-idempotency.test.ts` · baseline: fails (expected) · candidate: passes
- Changed files: examples/checkout/src/orders.ts, examples/checkout/src/payments.ts, examples/checkout/src/receipts.ts, examples/checkout/src/worker.ts, examples/checkout/test/regression/retry-idempotency.test.ts
- Lines changed: 85
- Patch: `repairs/cand_20261222T173558Z_29b961/patch.diff`
- Verification: case\_20261222T173357Z\_11f29a pass, case\_20261222T173353Z\_8e641e pass, case\_20261222T173357Z\_11f29a pass
- Quality gate: **unavailable** (unavailable) · no quality gate checker is configured

### Candidate cand\_20261222T174408Z\_ca0a14

- State: quality\_pending · attempt 1 · finding fnd\_20261222T174408Z\_9f00b1
- Branch: `encore/repair/fnd_20261222T174408Z_9f00b1/a1`
- Candidate SHA: `c61f9863701fdbff8bd1b91d2ce2687510a83751`
- Regression test: `test/regression/idempotent-checkout.test.ts` · baseline: fails (expected) · candidate: passes
- Changed files: examples/checkout/src/orders.ts, examples/checkout/src/payments.ts, examples/checkout/src/receipts.ts, examples/checkout/src/worker.ts, examples/checkout/test/regression/idempotent-checkout.test.ts
- Lines changed: 87
- Patch: `repairs/cand_20261222T174408Z_ca0a14/patch.diff`
- Verification: case\_20261222T174353Z\_f14b5b pass, case\_20261222T173353Z\_8e641e pass, case\_20261222T173357Z\_11f29a pass, case\_20261222T174353Z\_f14b5b pass
- Quality gate: **unavailable** (unavailable) · no quality gate checker is configured

### Candidate cand\_20261222T175413Z\_cb71f8

- State: quality\_pending · attempt 1 · finding fnd\_20261222T175413Z\_006b4b
- Branch: `encore/repair/fnd_20261222T175413Z_006b4b/a1`
- Candidate SHA: `605289b6850f16972715c97b27bc163249e4f5ec`
- Regression test: `test/regression/idempotent-checkout.test.ts` · baseline: fails (expected) · candidate: passes
- Changed files: examples/checkout/src/orders.ts, examples/checkout/src/payments.ts, examples/checkout/src/receipts.ts, examples/checkout/src/worker.ts, examples/checkout/test/regression/idempotent-checkout.test.ts
- Lines changed: 84
- Patch: `repairs/cand_20261222T175413Z_cb71f8/patch.diff`
- Verification: case\_20261222T175357Z\_e43c29 pass, case\_20261222T173353Z\_8e641e pass, case\_20261222T173357Z\_11f29a pass, case\_20261222T175357Z\_e43c29 pass
- Quality gate: **unavailable** (unavailable) · no quality gate checker is configured

### Candidate cand\_20261222T180410Z\_f29f31

- State: quality\_pending · attempt 1 · finding fnd\_20261222T180409Z\_9c997e
- Branch: `encore/repair/fnd_20261222T180409Z_9c997e/a1`
- Candidate SHA: `491fc58702097d217e1778b4bfe742dd22a154e7`
- Regression test: `test/regression/checkout-idempotency.test.ts` · baseline: fails (expected) · candidate: passes
- Changed files: examples/checkout/src/orders.ts, examples/checkout/src/payments.ts, examples/checkout/src/receipts.ts, examples/checkout/src/worker.ts, examples/checkout/test/regression/checkout-idempotency.test.ts
- Lines changed: 91
- Patch: `repairs/cand_20261222T180410Z_f29f31/patch.diff`
- Verification: case\_20261222T180353Z\_342419 pass, case\_20261222T173353Z\_8e641e pass, case\_20261222T173357Z\_11f29a pass, case\_20261222T180353Z\_342419 pass
- Quality gate: **unavailable** (unavailable) · no quality gate checker is configured

### Candidate cand\_20261222T180555Z\_ea9cbb

- State: quality\_pending · attempt 1 · finding fnd\_20261222T180427Z\_f3e8cb
- Branch: `encore/repair/fnd_20261222T180427Z_f3e8cb/a1`
- Candidate SHA: `d23ed11bfb648ed97b5757aa8a4e277e79d4c15e`
- Regression test: `test/regression/idempotent-checkout.test.ts` · baseline: fails (expected) · candidate: passes
- Changed files: examples/checkout/src/orders.ts, examples/checkout/src/payments.ts, examples/checkout/src/receipts.ts, examples/checkout/src/worker.ts, examples/checkout/test/regression/idempotent-checkout.test.ts
- Lines changed: 79
- Patch: `repairs/cand_20261222T180555Z_ea9cbb/patch.diff`
- Verification: case\_20261222T180357Z\_e500fe pass, case\_20261222T173353Z\_8e641e pass, case\_20261222T173357Z\_11f29a pass, case\_20261222T180357Z\_e500fe pass
- Quality gate: **unavailable** (unavailable) · no quality gate checker is configured

### Candidate cand\_20261222T181409Z\_1e4435

- State: quality\_pending · attempt 1 · finding fnd\_20261222T181409Z\_c9feaa
- Branch: `encore/repair/fnd_20261222T181409Z_c9feaa/a1`
- Candidate SHA: `5a1cdd3f9305d4ca8c18f2f691fe424140087473`
- Regression test: `test/regression/idempotent-checkout.test.ts` · baseline: fails (expected) · candidate: passes
- Changed files: examples/checkout/src/orders.ts, examples/checkout/src/payments.ts, examples/checkout/src/receipts.ts, examples/checkout/test/regression/idempotent-checkout.test.ts
- Lines changed: 76
- Patch: `repairs/cand_20261222T181409Z_1e4435/patch.diff`
- Verification: case\_20261222T181353Z\_2db488 pass, case\_20261222T173353Z\_8e641e pass, case\_20261222T173357Z\_11f29a pass, case\_20261222T181353Z\_2db488 pass
- Quality gate: **unavailable** (unavailable) · no quality gate checker is configured

### Candidate cand\_20261222T181543Z\_e2afea

- State: quality\_pending · attempt 1 · finding fnd\_20261222T181427Z\_5e2d89
- Branch: `encore/repair/fnd_20261222T181427Z_5e2d89/a1`
- Candidate SHA: `e7225e6df4ef7950e91c1e26b69b605686376f40`
- Regression test: `test/regression/idempotent-checkout.test.ts` · baseline: fails (expected) · candidate: passes
- Changed files: examples/checkout/src/orders.ts, examples/checkout/src/payments.ts, examples/checkout/src/receipts.ts, examples/checkout/test/regression/idempotent-checkout.test.ts
- Lines changed: 82
- Patch: `repairs/cand_20261222T181543Z_e2afea/patch.diff`
- Verification: case\_20261222T181358Z\_226d6d pass, case\_20261222T173353Z\_8e641e pass, case\_20261222T173357Z\_11f29a pass, case\_20261222T181358Z\_226d6d pass
- Quality gate: **unavailable** (unavailable) · no quality gate checker is configured

### Candidate cand\_20261222T182412Z\_818d98

- State: quality\_pending · attempt 1 · finding fnd\_20261222T182412Z\_f845d7
- Branch: `encore/repair/fnd_20261222T182412Z_f845d7/a1`
- Candidate SHA: `969427b949b025251decc7518665558fb8999a96`
- Regression test: `test/regression/idempotent-checkout.test.ts` · baseline: fails (expected) · candidate: passes
- Changed files: examples/checkout/src/orders.ts, examples/checkout/src/payments.ts, examples/checkout/src/receipts.ts, examples/checkout/src/worker.ts, examples/checkout/test/regression/idempotent-checkout.test.ts
- Lines changed: 78
- Patch: `repairs/cand_20261222T182412Z_818d98/patch.diff`
- Verification: case\_20261222T182353Z\_26936a pass, case\_20261222T173353Z\_8e641e pass, case\_20261222T173357Z\_11f29a pass, case\_20261222T182353Z\_26936a pass
- Quality gate: **unavailable** (unavailable) · no quality gate checker is configured

### Candidate cand\_20261222T182557Z\_56b740

- State: quality\_pending · attempt 1 · finding fnd\_20261222T182429Z\_e3beb7
- Branch: `encore/repair/fnd_20261222T182429Z_e3beb7/a1`
- Candidate SHA: `df60fef9d74c42f9ed696eedb39d33854de999a2`
- Regression test: `test/regression/idempotent-checkout.test.ts` · baseline: fails (expected) · candidate: passes
- Changed files: examples/checkout/src/orders.ts, examples/checkout/src/payments.ts, examples/checkout/src/receipts.ts, examples/checkout/test/regression/idempotent-checkout.test.ts
- Lines changed: 79
- Patch: `repairs/cand_20261222T182557Z_56b740/patch.diff`
- Verification: case\_20261222T182359Z\_6eb8db pass, case\_20261222T173353Z\_8e641e pass, case\_20261222T173357Z\_11f29a pass, case\_20261222T182359Z\_6eb8db pass
- Quality gate: **unavailable** (unavailable) · no quality gate checker is configured

### Candidate cand\_20261222T183410Z\_8fadef

- State: quality\_pending · attempt 1 · finding fnd\_20261222T183410Z\_b6b747
- Branch: `encore/repair/fnd_20261222T183410Z_b6b747/a1`
- Candidate SHA: `dc79af6a38de63632686c4316b1ecb0a1ac87ab3`
- Regression test: `test/regression/retry-idempotency.test.ts` · baseline: fails (expected) · candidate: passes
- Changed files: examples/checkout/src/orders.ts, examples/checkout/src/payments.ts, examples/checkout/src/receipts.ts, examples/checkout/test/regression/retry-idempotency.test.ts
- Lines changed: 80
- Patch: `repairs/cand_20261222T183410Z_8fadef/patch.diff`
- Verification: case\_20261222T183353Z\_2573a7 pass, case\_20261222T173353Z\_8e641e pass, case\_20261222T173357Z\_11f29a pass, case\_20261222T183353Z\_2573a7 pass
- Quality gate: **unavailable** (unavailable) · no quality gate checker is configured

### Candidate cand\_20261222T183602Z\_3dada0

- State: quality\_pending · attempt 1 · finding fnd\_20261222T183423Z\_9d9666
- Branch: `encore/repair/fnd_20261222T183423Z_9d9666/a1`
- Candidate SHA: `23087376ac819ede806dd9e730c02bf24235aaab`
- Regression test: `test/regression/checkout-idempotent-retry.test.ts` · baseline: fails (expected) · candidate: passes
- Changed files: examples/checkout/src/orders.ts, examples/checkout/src/payments.ts, examples/checkout/src/receipts.ts, examples/checkout/src/worker.ts, examples/checkout/test/regression/checkout-idempotent-retry.test.ts
- Lines changed: 73
- Patch: `repairs/cand_20261222T183602Z_3dada0/patch.diff`
- Verification: case\_20261222T183359Z\_54c23c pass, case\_20261222T173353Z\_8e641e pass, case\_20261222T173357Z\_11f29a pass, case\_20261222T183359Z\_54c23c pass
- Quality gate: **unavailable** (unavailable) · no quality gate checker is configured

### Candidate cand\_20261222T184408Z\_b8f1e9

- State: quality\_pending · attempt 1 · finding fnd\_20261222T184408Z\_eb38ab
- Branch: `encore/repair/fnd_20261222T184408Z_eb38ab/a1`
- Candidate SHA: `a48f0486f3cc38533e279c444947b402b7464739`
- Regression test: `test/regression/idempotent-checkout.test.ts` · baseline: fails (expected) · candidate: passes
- Changed files: examples/checkout/src/orders.ts, examples/checkout/src/payments.ts, examples/checkout/src/receipts.ts, examples/checkout/src/worker.ts, examples/checkout/test/regression/idempotent-checkout.test.ts
- Lines changed: 83
- Patch: `repairs/cand_20261222T184408Z_b8f1e9/patch.diff`
- Verification: case\_20261222T184353Z\_5fbb7d pass, case\_20261222T173353Z\_8e641e pass, case\_20261222T173357Z\_11f29a pass, case\_20261222T184353Z\_5fbb7d pass
- Quality gate: **unavailable** (unavailable) · no quality gate checker is configured

### Candidate cand\_20261222T185423Z\_bc3ff3

- State: quality\_pending · attempt 1 · finding fnd\_20261222T185423Z\_14ee74
- Branch: `encore/repair/fnd_20261222T185423Z_14ee74/a1`
- Candidate SHA: `23cfd63f139142cd0652f4ec36f556a09488eaa1`
- Regression test: `test/regression/idempotent-checkout.test.ts` · baseline: fails (expected) · candidate: passes
- Changed files: examples/checkout/src/orders.ts, examples/checkout/src/payments.ts, examples/checkout/src/receipts.ts, examples/checkout/src/worker.ts, examples/checkout/test/regression/idempotent-checkout.test.ts
- Lines changed: 93
- Patch: `repairs/cand_20261222T185423Z_bc3ff3/patch.diff`
- Verification: case\_20261222T185353Z\_92b207 pass, case\_20261222T173353Z\_8e641e pass, case\_20261222T173357Z\_11f29a pass, case\_20261222T185353Z\_92b207 pass
- Quality gate: **unavailable** (unavailable) · no quality gate checker is configured

### Candidate cand\_20261222T201405Z\_2ad5dc

- State: quality\_pending · attempt 1 · finding fnd\_20261222T201405Z\_f9b88b
- Branch: `encore/repair/fnd_20261222T201405Z_f9b88b/a1`
- Candidate SHA: `506d0c2edd1479d56386751020a5910772007b83`
- Regression test: `test/regression/idempotent-checkout.test.ts` · baseline: fails (expected) · candidate: passes
- Changed files: examples/checkout/src/orders.ts, examples/checkout/src/payments.ts, examples/checkout/src/receipts.ts, examples/checkout/src/worker.ts, examples/checkout/test/regression/idempotent-checkout.test.ts
- Lines changed: 91
- Patch: `repairs/cand_20261222T201405Z_2ad5dc/patch.diff`
- Verification: case\_20261222T201353Z\_d30d47 pass, case\_20261222T173353Z\_8e641e pass, case\_20261222T173357Z\_11f29a pass, case\_20261222T201353Z\_d30d47 pass
- Quality gate: **unavailable** (unavailable) · no quality gate checker is configured

### Candidate cand\_20261222T231417Z\_8c5e89

- State: quality\_pending · attempt 1 · finding fnd\_20261222T231417Z\_cf4c39
- Branch: `encore/repair/fnd_20261222T231417Z_cf4c39/a1`
- Candidate SHA: `1386088572d9f520e6a9a846041c62ba2c503267`
- Regression test: `test/regression/idempotent-checkout.test.ts` · baseline: fails (expected) · candidate: passes
- Changed files: examples/checkout/src/orders.ts, examples/checkout/src/payments.ts, examples/checkout/src/receipts.ts, examples/checkout/src/worker.ts, examples/checkout/test/regression/idempotent-checkout.test.ts
- Lines changed: 90
- Patch: `repairs/cand_20261222T231417Z_8c5e89/patch.diff`
- Verification: case\_20261222T231353Z\_40b321 pass, case\_20261222T173353Z\_8e641e pass, case\_20261222T173357Z\_11f29a pass, case\_20261222T231353Z\_40b321 pass
- Quality gate: **unavailable** (unavailable) · no quality gate checker is configured

## What needs you

### Next actions

- Enable gate: Configure the Sonar gate.
- Quality gate for cand\_20261222T173412Z\_d7448e is unavailable: do not treat it as approved.
- Quality gate for cand\_20261222T173558Z\_29b961 is unavailable: do not treat it as approved.
- Quality gate for cand\_20261222T174408Z\_ca0a14 is unavailable: do not treat it as approved.
- Quality gate for cand\_20261222T175413Z\_cb71f8 is unavailable: do not treat it as approved.
- Quality gate for cand\_20261222T180410Z\_f29f31 is unavailable: do not treat it as approved.
- Quality gate for cand\_20261222T180555Z\_ea9cbb is unavailable: do not treat it as approved.
- Quality gate for cand\_20261222T181409Z\_1e4435 is unavailable: do not treat it as approved.
- Quality gate for cand\_20261222T181543Z\_e2afea is unavailable: do not treat it as approved.
- Quality gate for cand\_20261222T182412Z\_818d98 is unavailable: do not treat it as approved.
- Quality gate for cand\_20261222T182557Z\_56b740 is unavailable: do not treat it as approved.
- Quality gate for cand\_20261222T183410Z\_8fadef is unavailable: do not treat it as approved.
- Quality gate for cand\_20261222T183602Z\_3dada0 is unavailable: do not treat it as approved.
- Quality gate for cand\_20261222T184408Z\_b8f1e9 is unavailable: do not treat it as approved.
- Quality gate for cand\_20261222T185423Z\_bc3ff3 is unavailable: do not treat it as approved.
- Quality gate for cand\_20261222T201405Z\_2ad5dc is unavailable: do not treat it as approved.
- Quality gate for cand\_20261222T231417Z\_8c5e89 is unavailable: do not treat it as approved.

### Capabilities that are not ready

- **gate** is unavailable: no quality gate checker; gate evidence is unavailable Fix: Configure the Sonar gate.

## How Encore recovered

- Checkpoints: 464
- Resumes: 0
- Reused operations: 0
- Model calls: 156

This run was not interrupted. See the separate recovery drill evidence.

## Evidence and credits

### Evidence

| Label | Path | Digest |
| --- | --- | --- |
| Event log | `events.jsonl` | none |
| Run manifest | `manifest.json` | none |
| Finding fnd\_20261222T173412Z\_0f7119 evidence | `cases/case_20261222T173353Z_8e641e/evidence.json` | none |
| Finding fnd\_20261222T173428Z\_e08f3b evidence | `cases/case_20261222T173357Z_11f29a/evidence.json` | none |
| Finding fnd\_20261222T174408Z\_9f00b1 evidence | `cases/case_20261222T174353Z_f14b5b/evidence.json` | none |
| Finding fnd\_20261222T175413Z\_006b4b evidence | `cases/case_20261222T175357Z_e43c29/evidence.json` | none |
| Finding fnd\_20261222T180409Z\_9c997e evidence | `cases/case_20261222T180353Z_342419/evidence.json` | none |
| Finding fnd\_20261222T180427Z\_f3e8cb evidence | `cases/case_20261222T180357Z_e500fe/evidence.json` | none |
| Finding fnd\_20261222T181409Z\_c9feaa evidence | `cases/case_20261222T181353Z_2db488/evidence.json` | none |
| Finding fnd\_20261222T181427Z\_5e2d89 evidence | `cases/case_20261222T181358Z_226d6d/evidence.json` | none |
| Finding fnd\_20261222T182412Z\_f845d7 evidence | `cases/case_20261222T182353Z_26936a/evidence.json` | none |
| Finding fnd\_20261222T182429Z\_e3beb7 evidence | `cases/case_20261222T182359Z_6eb8db/evidence.json` | none |
| Finding fnd\_20261222T183410Z\_b6b747 evidence | `cases/case_20261222T183353Z_2573a7/evidence.json` | none |
| Finding fnd\_20261222T183423Z\_9d9666 evidence | `cases/case_20261222T183359Z_54c23c/evidence.json` | none |
| Finding fnd\_20261222T184408Z\_eb38ab evidence | `cases/case_20261222T184353Z_5fbb7d/evidence.json` | none |
| Finding fnd\_20261222T185423Z\_14ee74 evidence | `cases/case_20261222T185353Z_92b207/evidence.json` | none |
| Finding fnd\_20261222T201405Z\_f9b88b evidence | `cases/case_20261222T201353Z_d30d47/evidence.json` | none |
| Finding fnd\_20261222T231417Z\_cf4c39 evidence | `cases/case_20261222T231353Z_40b321/evidence.json` | none |
| Patch for cand\_20261222T173412Z\_d7448e | `repairs/cand_20261222T173412Z_d7448e/patch.diff` | `sha256:c053b89de343d7a8e8fc9ac5ab21f5974ef5a47393970472e5a46b45cda5ccf7` |
| Patch for cand\_20261222T173558Z\_29b961 | `repairs/cand_20261222T173558Z_29b961/patch.diff` | `sha256:f28adda5508ee347b48a564b7d1e461206b3c03ea8b197cf68bc2e95538741c2` |
| Patch for cand\_20261222T174408Z\_ca0a14 | `repairs/cand_20261222T174408Z_ca0a14/patch.diff` | `sha256:133f9deb2c88266cb513417bd143a953d5d3c5f788cd7409e71068cf48c930d0` |
| Patch for cand\_20261222T175413Z\_cb71f8 | `repairs/cand_20261222T175413Z_cb71f8/patch.diff` | `sha256:9ade12afd7e9f0666dd6e0f13c86704b48d559090eaf70b3f0b92bd88c2035c0` |
| Patch for cand\_20261222T180410Z\_f29f31 | `repairs/cand_20261222T180410Z_f29f31/patch.diff` | `sha256:dc4adcffddd3734da45dbfb9b54b8a90b83bfb77e2673ae17ab4b338123cf132` |
| Patch for cand\_20261222T180555Z\_ea9cbb | `repairs/cand_20261222T180555Z_ea9cbb/patch.diff` | `sha256:fbf80b8001e0c175765d7dedbdd12d4eb222d1d286a5cad4610bd84c7f2afe54` |
| Patch for cand\_20261222T181409Z\_1e4435 | `repairs/cand_20261222T181409Z_1e4435/patch.diff` | `sha256:71a3d06a1e4398de2de75e454de8d15c8af6fcca2891277406f8ab3df4209947` |
| Patch for cand\_20261222T181543Z\_e2afea | `repairs/cand_20261222T181543Z_e2afea/patch.diff` | `sha256:e9932a564be52bac3c68c8d237d5221e064bcfcb9b07f6792683cb1844bae8af` |
| Patch for cand\_20261222T182412Z\_818d98 | `repairs/cand_20261222T182412Z_818d98/patch.diff` | `sha256:7f52a745605f8789dc700e938ee2c1192f140fec0b3280f98521f39fead72ce7` |
| Patch for cand\_20261222T182557Z\_56b740 | `repairs/cand_20261222T182557Z_56b740/patch.diff` | `sha256:63d09f3f445600326cc56b89f9e05c2bd4fd65f89327c5985bb982a3f0887397` |
| Patch for cand\_20261222T183410Z\_8fadef | `repairs/cand_20261222T183410Z_8fadef/patch.diff` | `sha256:bd195660f125a42ad9c9bba21313fb58ca3df74c2ae087bc8eb1d0d53d3796ea` |
| Patch for cand\_20261222T183602Z\_3dada0 | `repairs/cand_20261222T183602Z_3dada0/patch.diff` | `sha256:0a3334f8416cb665ff871078fdc96df0f4164818e794cd2b0c313bd94592c545` |
| Patch for cand\_20261222T184408Z\_b8f1e9 | `repairs/cand_20261222T184408Z_b8f1e9/patch.diff` | `sha256:d694f6bc23d8f8fc1c83da9e4aa5769c0fba28e25df6dccb174adb9d39a2d3fb` |
| Patch for cand\_20261222T185423Z\_bc3ff3 | `repairs/cand_20261222T185423Z_bc3ff3/patch.diff` | `sha256:3345693f0c86311d84e74d62f38a1f3992a0be8c1308741264f0dbc428c5598c` |
| Patch for cand\_20261222T201405Z\_2ad5dc | `repairs/cand_20261222T201405Z_2ad5dc/patch.diff` | `sha256:1c6415bd1ab27c6b75f2bd97971f8f4d7899fc3a9a323c773ab8a312eb6a7d4e` |
| Patch for cand\_20261222T231417Z\_8c5e89 | `repairs/cand_20261222T231417Z_8c5e89/patch.diff` | `sha256:885eb2339c32920462c37ea6de790c6d9f3f95ee7678ba60a898c0f7f808a4cd` |

### Credits

Built for WeMakeDevs Night Shift with Sonar's Tirion and SonarQube Cloud, and Future AGI's Omega. Sonar and Future AGI sponsor the hackathon.

Text attribution only; this does not imply endorsement by Sonar, Future AGI or WeMakeDevs.

- Night Shift event: [https://www.wemakedevs.org/hackathons/nightshift](https://www.wemakedevs.org/hackathons/nightshift)
- Tirion: [https://www.tirioncode.com](https://www.tirioncode.com)
- Omega: [https://github.com/future-agi/omega](https://github.com/future-agi/omega)
