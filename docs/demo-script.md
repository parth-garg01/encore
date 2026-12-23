# Demo script

This describes the video as it was made on 23 December 2026. It runs for 2 minutes 41 seconds at 1920x1080, with subtitles burned in. It is on [YouTube](https://youtu.be/bqtaoTpP7f0).

Every recording comes from a real session or a real run. Cuts and changed speeds are labelled on screen. The opening and the overnight numbers are drawn graphics. The pull request, SonarQube and morning report shots are screenshots.

## Shots

The times are where each shot starts, to the nearest second.

| Start | On screen | What the voice says |
| --- | --- | --- |
| 0:00 | A ₹500 order goes from the queue to the worker to payments, and is charged twice | The worker dies after the charge and before it saves the order. The retry charges the customer again |
| 0:11 | Title, with the credit to Parth Garg | Encore makes that moment happen on purpose, proves the damage and writes a repair for review |
| 0:23 | File writes from three Tirion sessions | Tirion wrote much of Encore, on three branches that all started within about a minute |
| 0:33 | Live recording of Tirion fixing a dashboard label | It finds the rule, changes one line, then runs the tests, the linter and the build |
| 0:47 | Dashboard timeline during a real run | What Scout, the lab, Examiner, Maintainer and Tirion each do |
| 1:11 | Two terminals: Encore running, and `kill -9` | We stop Encore while a repair is running. The run is still on disk |
| 1:27 | Dashboard after `resume` | A new process finds the unfinished repair and starts it again under the same ID |
| 1:37 | `npm run verify:evidence` | The evidence check reads the whole run and passes |
| 1:43 | `encore replay` on the original code, then on the patch | Order A was charged four times. Now it is charged once |
| 1:51 | Pull request 1, then its SonarQube page | Encore pushed Tirion's patch to a draft pull request. SonarQube passed that exact commit. Encore never merges |
| 2:07 | Numbers from the overnight run, with a mark for every worker stop and the log path | 6.25 hours, 76 cases, 323 worker stops, and 16 patches that passed their replays |
| 2:19 | The morning report | What broke, what it fixed, what went wrong on its own side, and what it needs from you |
| 2:29 | SonarQube page of `main` | The quality gate passes on Encore's own main branch too |
| 2:33 | Name, repository address and sponsor credits | Encore breaks your checkout at night, so your customers don't find the bug first |

## Where the footage comes from

**The pull request and its SonarQube result** come from a later smoke run, `run_20261223T064259Z_4ff215`, on commit `d3f790d`. SonarQube passed commit `3176df1` of [pull request 1](https://github.com/parth-garg01/encore/pull/1). The [log](../runs/repair-gate-run_20261223T064259Z_4ff215.log) has every step.

**The morning report** was made on 23 December from the saved data of the overnight run. **The gate on `main`** is a screenshot of the public SonarQube page from the same day.

**The double charge** is order A in `case_20261222T183353Z_2573a7`, from the overnight run. The order data is synthetic.

**Tirion building Encore** shows file writes from Tirion's own session records of 21 December. It is not a screen recording of that day.

| Branch | Session | Started, IST |
| --- | --- | --- |
| `build/runtime` | `sess_a3921691a348f5e2` | 18:14:47 |
| `build/lab` | `sess_22e636f0a123d423` | 18:15:26 |
| `build/review` | `sess_b8b2d45624210357` | 18:15:54 |

**Tirion at work** is a screen recording from 23 December. Tirion fixed a time label that was cut off in the dashboard, in 34 seconds with 9 tool calls. It changed one line in one file, which is commit `e0c8cfb`.

**The agents, the kill and the replay** all come from one smoke run, `run_20261223T052424Z_d75825`, on commit `2007959` with seed 42, the real lab, real Tirion and `claude-code:claude-sonnet-5-5`. This run is local and is not published as evidence.

- We killed controller process 96880 with `kill -9` while a repair was in flight, and typed `resume` about 16 seconds later.
- All 3 cases reproduced. All 3 repairs passed replay and stopped at `quality_pending`.
- `verify:evidence` passed, before the two replays were added to the run.
- The replayed case is `case_20261223T052424Z_ebeafb`, a lost payment response at H1 with a concurrent duplicate delivery.

| Order A | Charges | Orders | Receipts |
| --- | --- | --- | --- |
| Original code | 4 | 2 | 2 |
| Patch | 1 | 1 | 1 |

**The overnight numbers** come from `run_20261222T173353Z_8d1471`, in [evidence/overnight](../evidence/overnight). Encore did not crash in that run. The kill in the video belongs to the smoke run.

## Repeat it

These are the commands from the video. `run`, `resume` and both replays need the real lab. `run` and `resume` also use your Claude plan. Use your own process and case IDs.

```bash
npm run encore -- run --target checkout --profile smoke --seed 42
npm run encore -- status --run latest
kill -9 CONTROLLER_PID
npm run encore -- resume --run latest
npm run verify:evidence -- --run latest
npm run encore -- replay --run latest --case CASE_ID --revision baseline
npm run encore -- replay --run latest --case CASE_ID --revision candidate
```

`status` prints the controller's process ID on the lease line. Do not commit between these commands, because `resume` and the baseline replay refuse to run if the source commit has changed.

## Before uploading

- Watch the final render once with sound. Check that the subtitles match the voice and that no private path or token is visible.
- If a patch has a SonarQube result by then, the gate shot is out of date. It says that none of the 16 has been checked yet.
- Add the link to the README.
