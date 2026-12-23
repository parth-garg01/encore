# Sponsor feedback

**Draft. This has not been submitted to anyone.** It covers what happened while building and running Encore from 21 to 23 December 2026. The incidents come from the build diary, the three handoffs, the defect register, the lead's run notes and saved run results.

## Sonar: Tirion

We used Tirion 0.5.0.983 in two ways. It wrote much of Encore, and Encore calls it to repair the app under test. Both used the `claude_code` profile with `claude-sonnet-5-5`.

### What worked

The headless mode was good enough to build a product on. `--format result-json` gave us an exit classification, a session ID and an error we could act on, so Encore could treat a permission stop differently from a success.

Resuming a session worked well. Several build sessions stopped halfway, and we continued them with the same ID and kept the work. The state package stopped on quota after 310 seconds, then finished in a 75-second follow-up.

The repairs were real. In `run_20261222T101217Z_2a4673`, two of three attempts produced a small patch with a regression test that failed on the original code and passed on the patch. Both then passed our independent replay. They changed 57 and 70 lines and took 56 and 42 seconds.

The six-hour run, `run_20261222T173353Z_8d1471`, was better still. Encore called Tirion 16 times, and all 16 calls succeeded. None stopped for a permission, the plan quota or a stream failure. The sessions took 38 to 56 seconds each and changed 73 to 93 lines. Every regression test failed on the original code and passed on the patch, and every patch passed replay. The 16 fixes are close variations on one idea, since the findings share a root cause, so this shows consistency more than range.

`fail-on-ask` did what it says. Tirion never went ahead with something it had not been allowed to do, and we never loosened that mode.

The installer was also easy to trust. It works at user level, needs no admin rights and checks the developer signature.

### What broke or slowed us down

**Provider profile flag.** Passing the profile as a CLI flag failed with "Build Provider profile ... not defined in the admitted settings". Setting `TIRION_BUILD_PROVIDER_PROFILE` worked. It would help if the flag accepted built-in profiles, or if the error named the variable.

**Permission stops late in a task.** Several sessions wrote all their files, then ended as `permission_fail` because of a check at the end, such as a compound shell command or a background server. In unattended use, that turns nearly finished work into a failure. In one repair test, the patch was correct but Tirion then tried a shell command to prove the original failure, so we had to reject the result. It happened again in our main run: the third repair stopped after 23 seconds. We changed our prompt to say that our controller runs the tests. That helped but did not remove the problem in that run. It did not happen in the six-hour run.

**Hanging without a message.** After the six-hour run, three Tirion sessions hung while opening a file and never got further. Their worktrees were under `~/Documents`. On that Mac, opening the folder blocked for programs started from our terminal, and a plain directory read blocked in the same way. Tirion reads parent folders when it starts, so it got stuck there. We think an unanswered macOS privacy prompt was the reason, but we have not proved it.

The block is not Tirion's fault. What would help is a message that names the path when a file open hangs, or a shorter limit for startup than for the whole task.

An earlier timeout may have the same cause. Our sponsor check asked for one small edit and reached our 600-second limit, and the same test passed in 21 seconds when repeated alone. That session ran in a temporary folder and stopped at a later startup step, so the link is only probable.

**Tirion outlives the program that started it.** We start Tirion as a separate process group, so it kept running when we killed Encore. That was our bug to fix, and we did. An option to exit when the parent process dies would still help anyone who runs Tirion from another program.

**`.env.example` treated as a secret.** Two sessions stopped when they tried to read it. The file holds only placeholders. Being careful here is reasonable, but it surprised us twice.

**Sandbox limits for integration work.** Tirion could not start Postgres or Redis in its sandbox, and Chromium was blocked too. We ran every integration and browser test outside Tirion. A documented way to allow named local services would have let it check much more of its own work.

**Quota and stream failures.** Tirion shared our Claude plan with the other agents. Work stopped on the plan limit at about 18:40 and 21:00 IST on 21 December, and a product repair hit it the next day. That is our plan's limit, not a Tirion fault. The error did give the reset time, which was useful. Three other Tirion runs, across two sessions, ended with a "provider stream failed" error.

### What we missed

- A way to list the permissions a task will need before it starts, or a dry check of the prompt against the current permissions.
- A result that separates "the edits are complete, a later command was refused" from "the task failed".
- An example of running Tirion from another program, covering result fields, exit codes and safe retries together.

## Sonar: SonarQube Cloud

We connected the project on 23 December, after the six-hour run, so its 16 repairs were never analysed. Later that day the gate passed on `main`, and it passed for one real repair in [pull request 1](https://github.com/parth-garg01/encore/pull/1).

**What worked.** The first analysis flagged 70 issues, and 17 are left. The gate also caught a real gap: the new dashboard code had 0% unit coverage, because browser tests did not count. We wrote the missing tests. For the repair, the result arrived in the pull request about two and a half minutes after Encore opened it.

**What slowed us down.** `/api/project_analyses/search` accepts a `pullRequest` parameter but ignores it and returns the main branch. For a tool that must match a result to one exact commit, that is dangerous. We now use `/api/project_pull_requests/list`, which gives the commit. An error for the unsupported parameter would have saved time.

**What we missed.** A documented way to ask for the gate of one commit, on a branch or in a pull request.

## Future AGI: Omega

We used Omega 1.9.0 to run three roles, Scout, Examiner and Maintainer, as checkpointed workflows.

### What worked

Checkpoint and resume held up under a hard kill. Before building on it, we killed a small workflow with SIGKILL during a tool step and resumed it in a new process. The finished model step was not called again, and the run succeeded.

The same thing works in the product. In our recovery test, Scout is not asked again for a plan it already made. We killed Encore at four points on the real lab, and the resumed runs passed all the checks we had at the time. Those checks missed a Tirion process left running, which was our bug and not Omega's. One drill had to be repeated because we committed during it and Encore refused the changed source. Those drills used our fixed-rule `policy` model, so they test recovery rather than model quality.

The `workflow.checkpointed` event let us store checkpoints in our own format. `ModelProvider` let us add three things around model calls without changing Omega: a budget, a time limit and strict output checks.

Omega also warned us about a real risk. `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT` told us that tool steps had no journal, and that shaped our design.

### What broke or slowed us down

**An interrupted tool step runs again on resume.** This is reasonable, but it matters a great deal when the tool charges a card, edits code or opens a pull request. We built our own journal to record each action before it starts and reconcile it after a crash. The warning was good. A full example of a safe journal beside the resume guide would have saved us work.

**`agent()` and `agent.spec`.** The workflow runner's `agents` list needs `agent.spec`, not the value returned by `agent()`. It is easy to pass the wrong one.

**Using a Claude plan.** We had no API keys, and Omega's supported route is to run the user's own `claude` program. We found that by reading Omega's source, then wrote a custom provider that uses the same arguments. A ready-made provider for `AgentWorkflowRunner`, or a documented example, would help.

### What we missed

- A tested example of a side effect that survives a crash, including the case where the result is unknown.
- A clear list of which steps are reused and which run again on resume.
- A crash-test helper. We wrote our own to kill the process at a chosen step.

### The six-hour run

Omega ran the three roles for 6.25 hours in one process. All 156 role decisions came from the model, and no workflow failed. Encore did not crash during the run, so it says nothing new about resume.

A later check on `811eaac` also passed a real handoff through Omega, with two calls to Haiku 4.5.

The journal warning still appears when a run starts, because Omega cannot see that Encore keeps its own journal. A way to tell Omega that effects are journaled elsewhere would be welcome.

One problem was ours, and we mention it only because others may hit it. In an earlier 15-minute rehearsal, our scheduling code overflowed the stack while the run was idle, and the process exited. We fixed it before the six-hour run.

## Before submitting

- Fill in or remove each `PENDING` item.
- Check the sponsor forms for required questions and length limits.
- Get the owner's approval. Nothing here should be sent automatically.
