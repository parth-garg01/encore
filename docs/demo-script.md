# Demo script

Target length is 2:57, and the final video must stay under three minutes. Every shot has to come from a real run. Put a visible label on each time cut and on any footage that is sped up. If a recording is missing, drop the shot or say it is pending. Do not stage a replacement.

## Before recording

The main run is `run_20261222T173353Z_8d1471`, the six-hour qualifying run on commit `8adfbcd`. Its files are in the ignored `runs/` directory of the checkout that made them, and a sanitized copy is in [evidence/overnight](../evidence/overnight). Record from that checkout.

Do not work on the original run. It is evidence, and some commands write to it. Make a copy, about 110 MB, and point Encore at the copy:

```bash
npm run build
mkdir -p .encore/demo-runs
cp -R runs/run_20261222T173353Z_8d1471 .encore/demo-runs/
export ENCORE_RUNS_DIR=.encore/demo-runs
RUN=run_20261222T173353Z_8d1471
```

The commands below use `$RUN`. Those marked **tested** were run against a copy like this one.

Do not use `encore replay --revision baseline` in the video. It refuses to run unless the checkout is at `8adfbcd`, the commit of the run. The lab command in shot 1 does the same job without that limit.

Do not commit during a drill. The resume exits 5 if the source commit changed.

## Shots

### 1. The problem, 0:00 to 0:15

Show one ₹500 order charged twice after a real interruption. **Tested:**

```bash
node -e 'console.table(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).counts)' \
  .encore/demo-runs/$RUN/cases/case_20261222T183353Z_2573a7/observation-exercise-1.json
```

The table shows order A with 2 successful charges, 1 order and 1 receipt. Order C, which was not interrupted, has 1 of each. The worker was stopped once at H2, with a single delivery. Attempts 2 and 3 gave the same counts, and the control gave 1 of each for both orders.

For live footage, run the case again. This takes a few seconds. **Tested:**

```bash
node packages/lab/src/cli.ts replay \
  --case .encore/demo-runs/$RUN/cases/case_20261222T183353Z_2573a7/case.json \
  --source examples/checkout --out .encore/demo-h2
```

It exits 1, because the case fails on the original code. Order A has 2 charges.

> "This customer placed one ₹500 order. The worker died after the charge and before saving the order. The retry charged them again."

### 2. How it was built, 0:15 to 0:35

Show real footage of Tirion working and the three parallel workstreams. `PENDING: confirm that build footage exists.` No recording is listed in the build notes.

If there is none, show the real history and the session tables in the handoffs, and say that is what they are:

```bash
git log --graph --oneline build/runtime build/lab build/review
```

The three branches started from `351cf3f`. The handoffs record the same start time for all three, 18:10 IST on 21 December.

> "Three agents built the runtime, the lab and the review tools in parallel. Tirion wrote much of the code."

### 3. Finding the failure, 0:35 to 1:00

Open the dashboard on the copy. **Tested:**

```bash
npm run encore -- dashboard --run $RUN
```

Open the finding `fnd_20261222T183410Z_b6b747`, which belongs to the case in shot 1. Show why Scout chose it: H2 had been covered only with duplicate deliveries, so a single delivery was new. Then show the interruption, the stored counts and Examiner's analysis.

> "Scout picks where to interrupt. The lab stops the worker there. Plain code counts the charges, orders and receipts, and Examiner explains the result."

### 4. Killing Encore itself, 1:00 to 1:30

```bash
ENCORE_MODEL=policy npm run encore -- drill --kill-after case-active --seed 7
```

Show the run ID, then the ten `PASS` lines. The supporting run is `run_20261223T005941Z_7e92c7`, on commit `a27e140`. The drill killed Encore with one case finished, a second case running and a Tirion repair under way. The new process recovered both unfinished operations under their original IDs and did not repeat the finished case. All four cases appear once, and the 233 events have no gaps.

The tenth line, `no-editor-left`, matters here. Tirion outlives a killed Encore, and the resumed process stopped the old one before starting the repair again.

The drill took about four and a half minutes, so this shot needs a labelled cut. With the real lab, a drill also runs Tirion and uses the Claude plan. Keep **policy model, non-qualifying drill** on screen. This is a separate run: Encore did not crash during the six-hour run.

> "Now we kill Encore. A new process picks up from the last checkpoint. It stops the old repair, starts it again, and leaves the finished case alone."

### 5. The fix, 1:30 to 2:00

Show the patch for the same finding, `cand_20261222T183410Z_8fadef`. **Tested**, in the repository that made the run:

```bash
git show dc79af6a38 -- examples/checkout/src
git show dc79af6a38 -- examples/checkout/test/regression
```

Tirion session `sess_b0e9f4f72573dfe7` changed 4 files and 80 lines in 55 seconds. It added an idempotency key to the charge and the receipt, and a lock with a check before the order insert. The regression test failed on the original code and passed on the patch.

Then show the replay of the same interruption on the patch. **Tested:**

```bash
node -e 'console.table(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).counts)' \
  .encore/demo-runs/$RUN/repairs/cand_20261222T183410Z_8fadef/replay/1/original/observation-replay-1.json
```

Orders A, B and C each have 1 charge, 1 order and 1 receipt. A took 2 attempts, which shows that it was interrupted and retried. A and B are two real purchases by the same customer for the same ₹500. Encore added B for the replay.

The patch also passed on new orders and on two earlier problem cases, with a control for each.

For live footage, replay it on the patch. This also takes a few seconds. **Tested:**

```bash
npm run encore -- replay --run $RUN --case case_20261222T183353Z_2573a7 --revision candidate
```

It prints a pass. This replay uses only orders A and C, so use the saved table above when you talk about order B.

> "Tirion wrote this patch and its test. Same order, same interruption, one charge. The second ₹500 order still goes through."

### 6. The quality gate, 2:00 to 2:25

`PENDING: SonarQube Cloud project, analysed commit and gate result for main and the candidate.`

No analysis has run yet. Until one has, show the gate as it is. **Tested:**

```bash
npm run encore -- status --run $RUN
```

All 16 candidates are at `quality_pending`.

> "All sixteen patches passed their replays. None has a SonarQube result, so Encore will not call any of them ready."

If an analysis exists by recording time, replace the line and show the real project page with the commit visible.

### 7. The night's result, 2:25 to 2:50

Check the evidence on screen. **Tested:**

```bash
npm run verify:evidence -- --run $RUN --expect overnight
```

It prints 6.25 hours, 76 cases, 404 lab executions, 156 model calls and 323 worker stops, then `verify-evidence: PASSED`. It also prints a quality warning for each candidate. Leave the warnings in the shot.

Then open `.encore/demo-runs/$RUN/report.html` and show the start and end times and the "What needs you" section. The report's headline says "16 distinct defects". Do not repeat that phrase, because the findings share one root cause.

> "It ran for six and a quarter hours without crashing. 62 of 76 cases reproduced a failure. They come down to one weakness: a repeated job isn't safe. Eight cases were blocked by a bug in our own lab, which we fixed after the run."

The fix is `ce14377`. The blocked combination then passed 35 of 35 executions on the real lab. Do not suggest that the six-hour run includes that result.

### 8. Credits, 2:50 to 2:57

Show the repository address, `github.com/parth-garg01/encore`, and this text:

> Built for WeMakeDevs Night Shift with Sonar's Tirion and SonarQube Cloud, and Future AGI's Omega. Sonar and Future AGI sponsor the hackathon.

## Final check

- The video is under three minutes.
- Cuts and sped-up footage are labelled.
- Policy-model footage is labelled non-qualifying.
- No terminal shows a token, an environment dump or a private path.
- Every number on screen matches the run ID shown with it.
- No `PENDING` text is left in the narration.
