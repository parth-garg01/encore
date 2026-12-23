![The morning note: 323 worker crashes in 6 hours 15 minutes, what broke, what was fixed, what went wrong and what needs a decision](morning.png)

[Listen to the voice note](morning.m4a?raw=true) (about a minute)

# Good morning.

**I crashed your checkout worker 323 times in 6 hours 15 minutes. It broke, and nothing is ready to merge.**

## What broke

- 62 of 76 cases failed three times out of three, while the same orders were fine without a crash.
- I filed 16 findings, but every one breaks the same rule: one order, one charge. Expect one weakness, not 16.
- Your checkout overcharged my pretend customers by ₹3,11,290. No real money moved.

## What I fixed

- Tirion wrote 16 patches. All of them survived the same crash when I replayed it.
- That is not the same as fixed. None has passed the SonarQube gate, so I count zero finished repairs.

## What went wrong on my side

- My own test lab failed in 8 cases. They say nothing about your checkout.
- 2 cases failed in a different way each time, so I called them inconclusive.

## What I need from you

- Do not merge the 16 waiting patches yet. Put one through SonarQube first.
- Run the 10 cases without an answer again.

## Every patch

| Where I crashed the worker | Lines | SonarQube | Patch |
| --- | --- | --- | --- |
| after the charge, before the answer arrived | 91 | unavailable | [diff](../evidence/overnight/repairs/cand_20261222T173412Z_d7448e/patch.diff) |
| after the charge, before saving the order | 85 | unavailable | [diff](../evidence/overnight/repairs/cand_20261222T173558Z_29b961/patch.diff) |
| after saving the order, before the receipt | 87 | unavailable | [diff](../evidence/overnight/repairs/cand_20261222T174408Z_ca0a14/patch.diff) |
| after the receipt, before closing the job | 84 | unavailable | [diff](../evidence/overnight/repairs/cand_20261222T175413Z_cb71f8/patch.diff) |
| after the charge, before saving the order | 91 | unavailable | [diff](../evidence/overnight/repairs/cand_20261222T180410Z_f29f31/patch.diff) |
| after saving the order, before the receipt | 79 | unavailable | [diff](../evidence/overnight/repairs/cand_20261222T180555Z_ea9cbb/patch.diff) |
| after the charge, before the answer arrived | 76 | unavailable | [diff](../evidence/overnight/repairs/cand_20261222T181409Z_1e4435/patch.diff) |
| before the charge | 82 | unavailable | [diff](../evidence/overnight/repairs/cand_20261222T181543Z_e2afea/patch.diff) |
| after the charge, before the answer arrived | 78 | unavailable | [diff](../evidence/overnight/repairs/cand_20261222T182412Z_818d98/patch.diff) |
| before the charge | 79 | unavailable | [diff](../evidence/overnight/repairs/cand_20261222T182557Z_56b740/patch.diff) |
| after the charge, before saving the order | 80 | unavailable | [diff](../evidence/overnight/repairs/cand_20261222T183410Z_8fadef/patch.diff) |
| after saving the order, before the receipt | 73 | unavailable | [diff](../evidence/overnight/repairs/cand_20261222T183602Z_3dada0/patch.diff) |
| after the receipt, before closing the job | 83 | unavailable | [diff](../evidence/overnight/repairs/cand_20261222T184408Z_b8f1e9/patch.diff) |
| after the receipt, before closing the job | 93 | unavailable | [diff](../evidence/overnight/repairs/cand_20261222T185423Z_bc3ff3/patch.diff) |
| no crash point recorded | 91 | unavailable | [diff](../evidence/overnight/repairs/cand_20261222T201405Z_2ad5dc/patch.diff) |
| after the receipt, before closing the job | 90 | unavailable | [diff](../evidence/overnight/repairs/cand_20261222T231417Z_8c5e89/patch.diff) |

Night shift: 23:03 IST to 05:18 IST. Run `run_20261222T173353Z_8d1471`. The [full report](../evidence/overnight/report.md) has the evidence.

---

Encore writes this page at the end of every run. This one was made on 23 December from the saved data of the overnight run, because the page did not exist when that run ended at 05:18 IST. The report that Encore wrote that morning is [report.md](../evidence/overnight/report.md). Plain code writes every sentence from the counts, not a model. To make it yourself: `npm run encore -- report --run RUN_ID --voice`.
