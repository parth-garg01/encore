# Demo script

Target length is 2:57, and the final video must stay under three minutes. Every shot has to come from a real run. Put a visible label on each time cut and on any footage that is sped up. If a recording is missing, drop the shot or say it is pending. Do not stage a replacement.

## Before recording

Work in a checkout of the commit you plan to show, with the lab set up as described in the [README](../README.md). Build the dashboard and make sure no other run is active.

```bash
npm run build
npm run encore -- doctor
```

Do not commit during a take. A resume or baseline replay exits 5 if the source commit changed.

The shots below point to runs from 22 December 2026. Their evidence is in the ignored `runs/` directory of the checkout that made them, so record there, or make new runs and update the IDs. Commands that read or replay an old run need that same checkout, and a baseline replay also needs the commit the run started from. Do not touch a checkout that has the six-hour run in progress.

Shots 1 and 3 run the lab. Shot 4 with the real lab also runs Tirion and uses the Claude plan. The rest only read saved evidence.

## Shots

### 1. The problem, 0:00 to 0:15

Show one ₹500 order charged twice after a real interruption.

```bash
node packages/lab/src/cli.ts replay \
  --case runs/run_20261222T094858Z_e6b322/cases/case_20261222T094858Z_8983fc/case.json \
  --source examples/checkout --out .encore/demo-h2
```

This is a single delivery stopped at H2. In the recorded run, order A ended with 2 successful charges, 1 order and 1 receipt in all three attempts, and the control ended with 1 of each. The lab command exits 1 because the case failed, as expected.

The case comes from a drill that used the `policy` model, so label it **non-qualifying drill, real lab**.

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

Open the dashboard on the main run and step through Scout, Examiner and Maintainer.

```bash
npm run encore -- dashboard --run run_20261222T101217Z_2a4673
```

Use case `case_20261222T101221Z_1d8821`, which Scout planned at H2 with a duplicate delivery. Show Scout's reason, the interruption, and the stored counts. Order A had 3 charges, 2 orders and 2 receipts in all three attempts, and the control passed. This run used `claude-code:claude-sonnet-5-5` and is marked qualifying. It lasted 3 minutes 43 seconds, so do not call it overnight.

If you need live footage of a worker being stopped, run a new smoke run and use its own ID and numbers:

```bash
npm run encore -- run --target checkout --profile smoke --seed 42
```

> "Scout picks where to interrupt. The lab stops the worker there. Plain code counts the charges, orders and receipts, and Examiner explains the result."

### 4. Killing Encore itself, 1:00 to 1:30

```bash
ENCORE_MODEL=policy npm run encore -- drill --kill-after case-active --seed 7
```

Show the run ID, then the nine `PASS` lines. The supporting run is `run_20261222T094858Z_e6b322`. The drill killed Encore with one case finished and two operations in flight. The new process recovered both under their original IDs and did not repeat the finished case. All four cases appear once, and the 201 events have no gaps.

It took about four and a half minutes, so this shot needs a labelled cut. Keep **policy model, non-qualifying drill** on screen.

> "Now we kill Encore. A new process picks up from the last checkpoint. The finished case is not run again."

### 5. The fix, 1:30 to 2:00

Show the patch and its regression test:

```bash
less runs/run_20261222T101217Z_2a4673/repairs/cand_20261222T101432Z_bbed49/patch.diff
```

Tirion session `sess_96bf171ca3a37d4b` changed 5 files and 70 lines. It added an idempotency key to the charge and receipt, and a locked check before the order insert. The regression test failed on the original code and passed on the patch.

Then replay the same interruption on the patch:

```bash
node packages/lab/src/cli.ts replay \
  --case runs/run_20261222T101217Z_2a4673/cases/case_20261222T101225Z_a0757c/case.json \
  --source runs/run_20261222T101217Z_2a4673/repairs/cand_20261222T101432Z_bbed49/cand_20261222T101432Z_bbed49-a1/examples/checkout \
  --out .encore/demo-fixed
```

In the recorded replay, orders A and B each had 1 charge, 1 order and 1 receipt. They are two real purchases by the same customer for the same amount. Try this command before filming: it has been checked against the CLI source but not run on this candidate.

Do not use `encore replay --revision candidate` here. It has a known path problem on real runs, described in the README.

> "Tirion wrote this patch and its test. Same order, same interruption, one charge. The second ₹500 order still goes through."

### 6. The quality gate, 2:00 to 2:25

`PENDING: SonarQube Cloud project, analysed commit and gate result for main and the candidate.`

No analysis has run yet. Until one has, show the gate as it is: the candidate stopped at `quality_pending` with the gate `unavailable`.

```bash
npm run encore -- status --run run_20261222T101217Z_2a4673
```

> "The replay passed, but there is no SonarQube result for this commit. Encore will not call it ready."

If an analysis exists by recording time, replace the line and show the real project page with the commit visible.

### 7. The night's result, 2:25 to 2:50

`PENDING: six-hour run ID, start and end times, totals and evidence link.`

```bash
npm run encore -- report --run OVERNIGHT_RUN_ID --formats html,md,json
npm run encore -- status --run OVERNIGHT_RUN_ID
```

Replace `OVERNIGHT_RUN_ID` with the real ID. Show the start and end times, the event log, one finding, and the "What needs you" section. Read the numbers from the report. A shorter run must not stand in for this one.

> "PENDING: write this line from the actual report."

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
