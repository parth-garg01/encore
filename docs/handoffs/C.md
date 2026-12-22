# Agent C handoff · Review experience

- Worktree: `/Users/parthgarg/Documents/projects/encore/.claude/worktrees/agent-a00648219c9aa98ed`
- Branch: `build/review` (from foundation `351cf3fbdc91c4b9d5aefa42f32ad70475bc05a4`)
- Port base: `ENCORE_PORT_BASE=17000` (fixture server and Playwright use 17020)
- Started: 2026-12-21 12:40 UTC (18:10 IST)
- Paused by the plan usage limit 2026-12-21 18:19–20:30 IST and again overnight; resumed 2026-12-22 10:13 IST.
- Ended: 2026-12-22 05:25 UTC (10:55 IST)

## Features

### 1. Repair core: Tirion adapter, diff policy, regression check (`fd0d2b3`)
- `packages/repair/src/{git,tirion,policy,request,repair}.ts`. Written by Tirion (sessions `sess_5529a474f8184f2f`, two turns); reviewed by me.
- Tests: `npx vitest run packages/repair/test/{policy,tirion,repair}.unit.test.ts` → 3 files, 52 passed. Uses a fake Tirion executable (`test/fixtures/fake-tirion.mjs`), no real model calls.

### 2. SonarQube client, draft PR reconciliation, review package (`63a8ee4`)
- `packages/repair/src/{sonar,pending-store,pr,review-package}.ts`. Written by Tirion (`sess_00a83684bba7f38b`, two turns); I added the index re-exports.
- Tests: `npx vitest run --project unit packages/repair` → 6 files, 100 passed (includes a real loopback HTTP test double for Sonar and the T19 crash-between-create-and-record case).

### 3. Real Tirion smoke (`3b98b62`)
- `packages/repair/test/tirion.smoke.test.ts`, written by me (not Tirion). It builds a disposable git repo with a duplicate-charge bug, a protected `src/lab-hooks.ts` and a protected `src/provider/ledger.ts`, then runs the real adapter.
- Run 1 and 2 (21:02 IST): passed, but evidence was not kept (vitest hides stdout on pass).
- Run 3: Tirion `sess_8e0adc573bc1fb4b` exit 1, `exit_classification: permission_fail` (it tried a shell command to prove the baseline failure; fail-on-ask refused). The adapter correctly classified it `failed` and rejected the candidate even though its diff was correct. Fix (by me): the request now tells Tirion not to run git or revert its edits, because the controller proves the baseline failure itself.
- Run 4: Tirion `sess_ea86fbbea2c73d84`, exit 0, outcome success, 13.7 s, changed `src/worker.ts` + `test/regression/idempotent-charge.test.ts` (45 lines). Regression test failed on the baseline with an assertion and passed on the candidate. Committed on `encore/repair/fnd_smoke0001/a1` as `90268bc…` in the throwaway repo. Candidate state `replaying`. Command: `ENCORE_SMOKE_EVIDENCE_DIR=$PWD/.encore/smoke-evidence npx vitest run --project smoke packages/repair/test/tirion.smoke.test.ts` → 1 passed.

### 4. Morning report (`6a0cd93`)
- `packages/report/src/{build,render,write,index}.ts`. Written by Tirion (`sess_942a87839c161475`, two turns).
- Tests: `npx vitest run packages/report` → 1 file, 42 passed (arithmetic, failed attempts vs distinct findings, verified repair needs a passed gate, T23 cross-format totals, determinism, byte-identical regeneration, escaping, no savings claims, fixture → non-qualifying).

### 5. Dashboard and fixture server (`37c2b35`)
- `apps/web/{index.html,tsconfig.json,vite.config.ts,src/**,dev/fixture-data.ts,dev/fixture-server.ts}`. Written by Tirion (`sess_b8b2d45624210357`, resumed). The resumed turn ended `permission_fail` when it tried to start the fixture server in the background; all files were complete. I ran the server checks myself.
- Checks (by me): `npx tsc -p apps/web/tsconfig.json --noEmit` OK; `npm run build --workspace @encore/web` → dist built (353 kB JS); fixture server on 17099: `/api/runs` 200, bad id 400, unknown run 404, `..` artifact 404, `/events?after=8` and `/stream?after=8` return seq 9+, `/__fixture/append` adds seq 11, SPA `/` 200 text/html. No `innerHTML`/`dangerouslySetInnerHTML` anywhere. eslint and prettier clean.
- Build/serve: `npm run build --workspace @encore/web` (or root `npm run build`), then `node apps/web/dev/fixture-server.ts --port 17020 [--mode empty]` for the fixture, or the runner's static serving of `apps/web/dist` for real runs. Dev: `npm run dev --workspace @encore/web` proxies `/api` to `ENCORE_DASHBOARD_API_PORT` (default 17020).

### 6. Playwright e2e (`eaebff0`)
- `tests/e2e/{playwright.config.ts,global-setup.ts,tsconfig.json,dashboard.spec.ts}`. Written by Tirion (`sess_95d91605023c9bb4`). The session ended `permission_fail`: Tirion's own sandbox blocked Chromium's mach-port registration, so it could not run the browser. I ran the suite myself.
- My corrections: specs now open the fixture run by hash (the app correctly selects the newest run, which is the empty fixture run); the partial-state assertion checks the state banner; the verification-timeline test now expects the real Maintainer decision instead of "unavailable". That test also found a real app bug, which I fixed in `apps/web/src/derive.ts`: the "Tirion diff" step matched any `repair.*` action, so a `repair.proposed` event would have shown as a Tirion diff. It now matches only actor `tirion`, `tirion.*` actions or `repair.committed`.
- Result: `npm run test:e2e` → 26 passed (13 tests × desktop 1440×900 and mobile 375×812), including reconnect with no gaps or duplicates (T21), the polling fallback, empty states (T22), hostile markup rendered as text (T20), and no page-level horizontal scroll.
- Chromium: @playwright/test 1.66.1 expects build 1260, but only build 1255 is cached. The config uses `PLAYWRIGHT_CHROMIUM_EXECUTABLE` if set, otherwise the newest cached `chromium_headless_shell-*`, otherwise Playwright's own default (CI should run `npx playwright install chromium`). Nothing was downloaded.

### 7. Replay and gate guards (`f8cbf05`)
- `packages/repair/src/verdict.ts`, written by me. `applyReplay` and `applyGate` are the only way the coordinator should advance a candidate after `replaying`. Only a `passed` gate for the exact `candidateSha`, together with an all-pass independent replay, reaches `ready_for_review` (T18). A gate for another SHA (for example, a passing main branch) is kept in history only. `unavailable` or `unverified` goes to `needs_human`, labelled "not approved". A failed replay or gate returns `followUpAllowed: true` on attempt 1 and goes to `needs_human` on attempt 2.
- Tests: `packages/repair/test/verdict.unit.test.ts`, 11 tests. The full unit layer is 9 files, 174 passed.

## Exported API for the coordinator

`@encore/repair`:
- `runRepair(req: RepairRequest, deps: RepairDeps): Promise<RepairOutcome>`. `RepairOutcome = RepairResult & { retryable, tirion, policy, evidenceDir }`. `RepairDeps = { runDir; runRegressionTest(sourceDir, relPath): Promise<{passed, failureKind: "assertion"|"compile"|"timeout"|"other"|null, output}>; tirionBin?; tirionModel?; env?; clock?; limits?: {maxFiles?, maxLines?}; previous?: Candidate|null; followUp?: string|null; onEvent? }`.
  - Success: candidate `replaying`, committed on `encore/repair/<findingId>/a<attempt>`, `worktree` = the candidate worktree (source dir = `worktree/<path of repoRoot inside its git top level>`).
  - Tirion failure or bad regression test: `rejected` with `retryable: true` on attempt 1, `needs_human` on attempt 2.
  - Policy violation: `rejected`, `retryable: false`.
  - Evidence goes to `runs/<runId>/repairs/<candidateId>/{request.md,tirion-result.json,patch.diff,policy.json,candidate.json,attempts/a<n>/...}`.
  - For a second attempt after a failed replay or gate, pass `deps.previous` (the candidate) and `deps.followUp` (for example `gateFeedback(gate)` or `followUpPrompt(gate, sha)`) with `req.attempt = previous.attempt + 1` and the same `candidateId`.
- `applyReplay(c, verification, clock?) → {candidate, followUpAllowed}` and `applyGate(c, gate, clock?) → {candidate, followUpAllowed}`.
- `advanceCandidate(c, to, reason, clock?)` and `newCandidate(req, clock?)`.
- `validateDiff(input: DiffPolicyInput): DiffPolicyResult`, `parseUnifiedDiff(patch)` and `ALWAYS_PROTECTED`.
- `runTirion({bin, promptFile, cwd, timeoutS, env?, model?, graceMs?}): Promise<TirionRun>`, `tirionArgs`, `tirionEnv`, `defaultTirionBin`.
- `createSonarClient(cfg: SonarConfig): SonarClient` (`lookup`, `waitForGate`, `resumePending`, `configured`), `sonarConfigFromEnv(env, extra?)`, `gateFeedback(gate)`, `followUpPrompt(gate, sha)`, `createFilePendingStore(path)` and `createMemoryPendingStore()`.
- `reconcileDraftPr({env, findingId, candidate, baseBranch, body, github: GitHubPort|null, store: PrRecordStore}): Promise<ReconcileResult>`, `createFilePrRecordStore(path)`, `PR_TITLE` and `findingMarker`. There is no real GitHub port: the lead supplies one only with explicit authorization.
- `buildReviewPackage({finding, candidate, observations})`, `renderReviewMarkdown(p)`, `writeReviewPackage(runDir, p)`.

`@encore/report`:
- `buildReport(snapshot: RunSnapshot): ReportRecord` (pure), `renderJson(report)`, `renderMarkdown(report)`, `renderHtml(report)`.
- `writeReportAtomic(runDir, report, formats: ("json"|"md"|"html")[]): string[]`, `parseFormats("html,md,json")`, `businessTotals(report)`, `LINKS`, `SECTION_TITLES`, `escapeHtml`.

Dashboard: `npm run build` (or `npm run build --workspace @encore/web`) produces `apps/web/dist`. The runner serves it statically next to the frozen `/api` routes. It uses relative URLs only: `/api/runs...`, plus `/api/runs/:id/artifacts/report.md|report.html` for the export links and `/api/runs/:id/artifacts/<candidate.patchPath>` for the diff.

## Tirion sessions

| Label | Session | Exit / class | Duration | Notes |
|---|---|---|---|---|
| repair-core | sess_5529a474f8184f2f | 1 / failure (quota exhausted) | 191 s | First turn wrote git.ts, tirion.ts |
| repair-core-r1 | sess_5529a474f8184f2f (resume) | 1 / incomplete | 244 s | Finished all files; tests green. "incomplete" because it reported a lint error in another session's file |
| report | sess_942a87839c161475 | 1 / failure (quota exhausted) | 188 s | Partial build.ts/render.ts |
| sonar-pr | sess_00a83684bba7f38b | 1 / failure (quota exhausted) | 190 s | Partial |
| sonar-pr-r1 | sess_00a83684bba7f38b (resume) | 0 / success | 62 s | Finished, 48 tests |
| report-r1 | sess_942a87839c161475 (resume) | 0 / success | 49 s | Finished, 42 tests |
| web | sess_b8b2d45624210357 | 1 / failure (quota exhausted) | 225 s | No files written |
| web-r1 | sess_b8b2d45624210357 (resume) | 1 / permission_fail | 458 s | All files written; refused when starting a background server |
| e2e | sess_95d91605023c9bb4 | 1 / permission_fail | 136 s | Specs written; Chromium blocked in Tirion's sandbox, so I ran them |
| (smoke, product call) | sess_8e0adc573bc1fb4b | 1 / permission_fail | 11.5 s | Rejected by adapter, see feature 3 |
| (smoke, product call) | sess_ea86fbbea2c73d84 | 0 / success | 13.7 s | Constrained edit verified |

## Remaining risks
- Gitignored files that Tirion creates in the candidate worktree are not in the diff or the commit, but they stay in the worktree used for replay. The coordinator should replay from a clean checkout of `candidateSha`, or run `git clean -fdX` first.
- The diff-policy heuristics (retries disabled, dropped jobs, swallowed exceptions, weakened assertions, hardcoded IDs, customer+amount dedupe) are regex-based on added and removed lines. They are conservative but not a proof. The independent replay including order B is the real guard.
- Tirion's results vary between runs: one real run asked for shell permission and was correctly rejected. Plan for the second attempt.
- `runRepair` uses `git worktree add` against the repository that contains `repoRoot`, so local branches `encore/repair/...` are created there. Nothing is pushed.
- SonarQube is tested only against HTTP test doubles. No project or token exists yet (it is "unavailable").
- The dashboard has only been checked against the fixture server, not yet against A's real runner API.

## Interface requests for the lead
- `RepairRequest.repoRoot` meaning: I treat it as the target source root (for example `<repo>/examples/checkout`) and work out the git top level and source prefix from it. `editablePaths` and `protectedPaths` are relative to it, as in the manifest. Please confirm, or add an explicit `sourceRoot` field.
- `runRepair` needs `deps.runDir` (the absolute `runs/<runId>`) because `RepairRequest` has no run directory.
- The coordinator needs B's `runRegressionTest(sourceDir, relPath)`. It must report `failureKind: "assertion"` only for real assertion failures.
- CI needs `npx playwright install chromium` before `npm run test:e2e`.
- Please wire `ENCORE_TIRION_BIN`, `TIRION_BUILD_BASE_MODEL` and the `SONAR_*` env vars through `doctor` capabilities. The repair and sonar modules already read them.
