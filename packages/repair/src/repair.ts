import fs from "node:fs";
import path from "node:path";
import {
  Candidate,
  CandidateId,
  FindingId,
  MAX_REPAIR_ATTEMPTS,
  RunId,
  SCHEMA_VERSION,
  Sha,
  assertRepairTransition,
  nowIso,
  plainText,
  sha256,
} from "@encore/contracts";
import type { RepairRequest, RepairResult, RepairState } from "@encore/contracts";
import {
  addDetachedWorktree,
  addWorktree,
  changedPaths,
  checkOutTree,
  commitTree,
  diffTrees,
  gitTopLevel,
  headCommit,
  removeWorktree,
  repairBranch,
  snapshotTree,
  worktreeGitDir,
} from "./git.ts";
import { formatChanged } from "./format.ts";
import { LeftoverEditorError, stopLeftoverEditor } from "./leftover-editor.ts";
import { validateDiff } from "./policy.ts";
import type { DiffPolicyResult } from "./policy.ts";
import { buildRepairRequestMarkdown } from "./request.ts";
import { defaultTirionBin, runTirion } from "./tirion.ts";
import type { TirionRun } from "./tirion.ts";

export interface RegressionRunResult {
  passed: boolean;
  failureKind: "assertion" | "compile" | "timeout" | "other" | null;
  output: string;
}

export type RepairEventDetail = Record<string, string | number | boolean | null>;

export interface RepairDeps {
  /** Absolute runs/<runId>; evidence goes to <runDir>/repairs/<candidateId>/. */
  runDir: string;
  /** `relPath` is relative to the source root. */
  runRegressionTest(sourceDir: string, relPath: string): Promise<RegressionRunResult>;
  tirionBin?: string;
  tirionModel?: string;
  env?: NodeJS.ProcessEnv;
  clock?: () => number;
  limits?: { maxFiles?: number; maxLines?: number };
  /** Continuing a candidate whose replay or gate failed (second attempt). */
  previous?: Candidate | null;
  /** Failing evidence or gate feedback for the follow-up prompt. */
  followUp?: string | null;
  onEvent?: (e: { action: string; status: "started" | "ok" | "failed" | "blocked" | "info"; detail: RepairEventDetail }) => void;
}

export interface RepairOutcome extends RepairResult {
  retryable: boolean;
  tirion: TirionRun | null;
  policy: DiffPolicyResult | null;
  evidenceDir: string;
}

/** Validated transition; entering `editing` from a failed replay or gate starts the next attempt. */
export function advanceCandidate(c: Candidate, to: RepairState, reason: string, clock: () => number = Date.now): Candidate {
  assertRepairTransition(c.state, to, c.attempt);
  const attempt = to === "editing" && (c.state === "replaying" || c.state === "quality_pending") ? c.attempt + 1 : c.attempt;
  return {
    ...c,
    state: to,
    attempt,
    transitions: [...c.transitions, { from: c.state, to, reason: reason.slice(0, 500), attempt, at: nowIso(clock) }],
  };
}

/** A fresh candidate in state "proposed". */
export function newCandidate(req: RepairRequest, clock: () => number = Date.now): Candidate {
  return {
    schemaVersion: SCHEMA_VERSION,
    runId: req.runId,
    at: nowIso(clock),
    correlationId: req.candidateId,
    candidateId: req.candidateId,
    findingId: req.findingId,
    attempt: req.attempt,
    state: "proposed",
    transitions: [],
    parentSha: req.baseSha,
    candidateSha: null,
    branch: null,
    patchHash: null,
    patchPath: null,
    changedFiles: [],
    linesChanged: 0,
    editor: { tool: "tirion", sessionId: null, exitCode: null, outcome: null, durationMs: null, summary: null },
    policyViolations: [],
    regressionTest: { path: null, failsOnBaseline: null, passesOnCandidate: null },
    verification: [],
    gate: null,
    gateHistory: [],
    prUrl: null,
    limitations: [],
    recommendedAction: null,
  };
}

function writeAtomic(file: string, data: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

function limit(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}

function validateRequest(req: RepairRequest): void {
  if (!Number.isInteger(req.attempt) || req.attempt < 1 || req.attempt > MAX_REPAIR_ATTEMPTS) {
    throw new Error(`repair attempt must be an integer from 1 to ${MAX_REPAIR_ATTEMPTS}, got ${String(req.attempt)}`);
  }
  FindingId.parse(req.findingId);
  CandidateId.parse(req.candidateId);
  RunId.parse(req.runId);
  Sha.parse(req.baseSha);
}

export async function runRepair(req: RepairRequest, deps: RepairDeps): Promise<RepairOutcome> {
  validateRequest(req);
  const clock = deps.clock ?? Date.now;
  const emit = (action: string, status: "started" | "ok" | "failed" | "blocked" | "info", detail: RepairEventDetail = {}): void => {
    try {
      deps.onEvent?.({ action, status, detail });
    } catch {
      /* observers never break a repair */
    }
  };

  // --- candidate record ------------------------------------------------------------------------------
  let cand: Candidate;
  if (deps.previous) {
    if (deps.previous.candidateId !== req.candidateId) throw new Error("previous candidate does not match the request");
    cand = advanceCandidate(deps.previous, "editing", "follow-up after failed replay or gate", clock);
    if (cand.attempt !== req.attempt)
      throw new Error(`request attempt ${req.attempt} does not follow the previous attempt ${deps.previous.attempt}`);
  } else {
    cand = advanceCandidate(newCandidate(req, clock), "editing", "repair started", clock);
  }

  const candidateDir = path.join(deps.runDir, "repairs", req.candidateId);
  const evidenceDir = path.join(candidateDir, "attempts", `a${req.attempt}`);
  const budgetLeft = req.attempt < MAX_REPAIR_ATTEMPTS;
  const branch = repairBranch(req.findingId, req.attempt);
  const worktreeDir = path.join(req.sandboxRoot, `${req.candidateId}-a${req.attempt}`);
  const baselineDir = `${worktreeDir}-baseline`;
  const start = deps.previous?.candidateSha ?? req.baseSha;

  let repoTop = req.repoRoot;
  let worktreeCreated = false;
  let tirion: TirionRun | null = null;
  let policy: DiffPolicyResult | null = null;
  let retryable = false;
  let keepWorktree = false;

  const cleanupWorktree = async (): Promise<void> => {
    if (!worktreeCreated) return;
    // No git command runs inside the worktree: without its `.git` file it would act on the main checkout.
    try {
      await removeWorktree(repoTop, worktreeDir);
    } catch {
      /* best effort */
    }
    worktreeCreated = false;
  };

  /**
   * A new worktree at the same path that holds exactly `tree`. Rebuilding is the only way to be rid of git-ignored files
   * (a shadowed node_modules, for example): no diff shows them, so the policy never saw them. Returns its git dir.
   */
  const rebuildWorktree = async (tree: string): Promise<string> => {
    await addWorktree(repoTop, worktreeDir, branch, start);
    const dir = await worktreeGitDir(worktreeDir);
    await checkOutTree(dir, worktreeDir, tree);
    return dir;
  };

  /** What differs from the checkout as it was checked (empty when nothing does). A failing check counts as a change. */
  const checkoutChanges = async (gitDir: string, head: string, tree: string): Promise<string[]> => {
    const changes: string[] = [];
    try {
      if ((await headCommit(gitDir, worktreeDir)) !== head) changes.push("HEAD");
      const dotGit = fs.lstatSync(path.join(worktreeDir, ".git"), { throwIfNoEntry: false });
      const sameGitDir =
        dotGit?.isFile() === true &&
        (await worktreeGitDir(worktreeDir).then(
          (d) => d === gitDir,
          () => false,
        ));
      if (!sameGitDir) changes.push(".git");
      const now = await snapshotTree(gitDir, worktreeDir, req.baseSha);
      if (now !== tree) changes.push(...(await changedPaths(repoTop, tree, now)).slice(0, 5));
    } catch (e) {
      changes.push(`the check failed: ${plainText(e instanceof Error ? e.message : String(e), 200)}`);
    }
    return changes;
  };

  /** Terminal failure of this attempt: rejected while attempts remain, needs_human at the budget. */
  const retryableFailure = (reason: string, limitation: string): void => {
    const to: RepairState = budgetLeft ? "rejected" : "needs_human";
    cand = advanceCandidate(cand, to, reason, clock);
    cand = { ...cand, limitations: [...cand.limitations, limit(limitation, 500)] };
    if (!budgetLeft)
      cand = { ...cand, recommendedAction: "Review the saved partial diff and evidence; automated repair attempts are exhausted." };
    retryable = budgetLeft;
    emit("repair.rejected", "failed", { candidateId: req.candidateId, attempt: req.attempt, reason: plainText(reason, 300), retryable });
  };

  try {
    repoTop = await gitTopLevel(req.repoRoot);
    const rel = path.relative(fs.realpathSync(repoTop), fs.realpathSync(req.repoRoot));
    const sourcePrefix = toPosix(rel);
    emit("repair.started", "started", { candidateId: req.candidateId, findingId: req.findingId, attempt: req.attempt });

    fs.mkdirSync(evidenceDir, { recursive: true });
    const requestFile = path.resolve(evidenceDir, "request.md");
    const recordFile = path.join(evidenceDir, "editor.json");
    // A controller that was killed during this attempt leaves its editor running in the same worktree path.
    const stopped = await stopLeftoverEditor({ recordFile, promptFile: requestFile, cwd: worktreeDir });
    if (stopped.length > 0) {
      const text = `An editor that an interrupted run left behind was stopped before this one started (pid ${stopped.join(", ")}).`;
      cand = { ...cand, limitations: [...cand.limitations, limit(text, 500)] };
      emit("tirion.leftover_stopped", "info", { candidateId: req.candidateId, attempt: req.attempt, processes: stopped.length });
    }
    writeAtomic(requestFile, buildRepairRequestMarkdown(req, { sourcePrefix, followUp: deps.followUp ?? null }));

    await addWorktree(repoTop, worktreeDir, branch, start);
    worktreeCreated = true;
    cand = { ...cand, branch };
    let gitDir = await worktreeGitDir(worktreeDir);

    // --- Tirion ----------------------------------------------------------------------------------------
    tirion = await runTirion({
      bin: deps.tirionBin ?? defaultTirionBin(deps.env ?? process.env),
      promptFile: requestFile,
      cwd: worktreeDir,
      timeoutS: req.timeoutS,
      recordFile,
      env: deps.env,
      model: deps.tirionModel,
    });
    writeAtomic(path.join(evidenceDir, "tirion-result.json"), `${JSON.stringify(tirion, null, 2)}\n`);
    cand = {
      ...cand,
      editor: {
        tool: "tirion",
        sessionId: tirion.sessionId,
        exitCode: tirion.exitCode,
        outcome: tirion.classification,
        durationMs: tirion.durationMs,
        summary: tirion.summary === "" ? null : limit(tirion.summary, 4000),
      },
    };
    emit("tirion.finished", tirion.classification === "success" ? "ok" : "failed", {
      candidateId: req.candidateId,
      classification: tirion.classification,
      exitCode: tirion.exitCode,
      durationMs: tirion.durationMs,
    });

    // Whatever Tirion did, keep the actual diff as evidence (a partial diff is useful after a failure).
    // The policy, patch.diff and the commit all come from this one tree.
    let checked = await snapshotTree(gitDir, worktreeDir, req.baseSha);
    if (tirion.classification === "success") {
      const formatted = await formatChanged(repoTop, worktreeDir, await changedPaths(repoTop, req.baseSha, checked));
      if (formatted.length > 0) checked = await snapshotTree(gitDir, worktreeDir, req.baseSha);
    }
    const patch = await diffTrees(repoTop, req.baseSha, checked);
    writeAtomic(path.join(evidenceDir, "patch.diff"), patch);

    if (tirion.classification !== "success") {
      await cleanupWorktree();
      const detail = tirion.error ?? (tirion.summary || "no detail");
      retryableFailure(`tirion ${tirion.classification}`, `Tirion ${tirion.classification}: ${plainText(detail, 300)}; partial diff saved`);
    } else {
      // --- diff policy -----------------------------------------------------------------------------------
      policy = validateDiff({
        patch,
        editablePaths: req.editablePaths,
        protectedPaths: req.protectedPaths,
        sourcePrefix,
        explanation: tirion.summary,
        maxFiles: deps.limits?.maxFiles,
        maxLines: deps.limits?.maxLines,
      });
      writeAtomic(path.join(evidenceDir, "policy.json"), `${JSON.stringify(policy, null, 2)}\n`);
      emit("policy.checked", policy.ok ? "ok" : "blocked", { candidateId: req.candidateId, violations: policy.violations.length });

      if (!policy.ok) {
        cand = {
          ...cand,
          policyViolations: policy.violations.map((v) => `${v.code}: ${v.message}${v.file ? ` (${v.file})` : ""}`),
          changedFiles: policy.files.map((f) => f.path),
          linesChanged: policy.linesChanged,
        };
        await cleanupWorktree();
        cand = advanceCandidate(cand, "rejected", `diff policy: ${policy.violations.map((v) => v.code).join(", ")}`, clock);
        emit("repair.rejected", "blocked", { candidateId: req.candidateId, attempt: req.attempt, reason: "policy", retryable: false });
      } else {
        // --- regression test: passes on the candidate, fails on the baseline for the business reason ----------
        const testRel = policy.regressionTests[0] ?? "";
        gitDir = await rebuildWorktree(checked);
        const candidateRun = await deps.runRegressionTest(path.join(worktreeDir, sourcePrefix), testRel);
        // The test had write access to the checkout; nothing it wrote may reach the commit or the baseline.
        const changes = await checkoutChanges(gitDir, start, checked);
        let baselineRun: RegressionRunResult | null = null;
        if (changes.length === 0 && candidateRun.passed) {
          try {
            await addDetachedWorktree(repoTop, baselineDir, req.baseSha);
            for (const t of policy.regressionTests) {
              const from = path.join(worktreeDir, sourcePrefix, t);
              const to = path.join(baselineDir, sourcePrefix, t);
              fs.mkdirSync(path.dirname(to), { recursive: true });
              fs.copyFileSync(from, to);
            }
            baselineRun = await deps.runRegressionTest(path.join(baselineDir, sourcePrefix), testRel);
          } finally {
            await removeWorktree(repoTop, baselineDir).catch(() => undefined);
          }
        }
        const failsOnBaseline = baselineRun === null ? null : !baselineRun.passed && baselineRun.failureKind === "assertion";
        writeAtomic(
          path.join(evidenceDir, "regression.json"),
          `${JSON.stringify(
            {
              path: testRel,
              candidate: { ...candidateRun, output: plainText(candidateRun.output, 4000) },
              baseline: baselineRun === null ? null : { ...baselineRun, output: plainText(baselineRun.output, 4000) },
            },
            null,
            2,
          )}\n`,
        );
        cand = { ...cand, regressionTest: { path: testRel, failsOnBaseline, passesOnCandidate: candidateRun.passed } };
        emit("regression.checked", candidateRun.passed && failsOnBaseline === true ? "ok" : "failed", {
          candidateId: req.candidateId,
          passesOnCandidate: candidateRun.passed,
          failsOnBaseline,
        });

        if (changes.length > 0) {
          const violation = `worktree-changed: the checkout was changed during the regression test run: ${changes.join(", ")}`;
          cand = {
            ...cand,
            policyViolations: [violation],
            changedFiles: policy.files.map((f) => f.path),
            linesChanged: policy.linesChanged,
          };
          await cleanupWorktree();
          cand = advanceCandidate(cand, "rejected", violation, clock);
          emit("repair.rejected", "blocked", {
            candidateId: req.candidateId,
            attempt: req.attempt,
            reason: "worktree-changed",
            retryable: false,
          });
        } else if (!candidateRun.passed) {
          await cleanupWorktree();
          retryableFailure("regression test fails on the candidate", `The regression test ${testRel} does not pass on the candidate.`);
        } else if (failsOnBaseline !== true) {
          await cleanupWorktree();
          const why = baselineRun?.passed
            ? "passes"
            : `fails with a ${baselineRun?.failureKind ?? "unknown"} error instead of an assertion`;
          retryableFailure(
            "regression test does not fail on the baseline",
            `The regression test ${testRel} ${why} on the baseline revision.`,
          );
        } else {
          // --- success: commit and hand over for the independent replay ------------------------------------
          const summaryLines = tirion.summary.split("\n").slice(0, 20).join("\n");
          gitDir = await rebuildWorktree(checked);
          const candidateSha = await commitTree(
            repoTop,
            worktreeDir,
            gitDir,
            checked,
            start,
            `fix(checkout): repair ${req.findingId} attempt ${req.attempt}\n\n${summaryLines}`,
            branch,
          );
          const patchCopy = path.join(candidateDir, "patch.diff");
          writeAtomic(patchCopy, patch);
          cand = {
            ...cand,
            candidateSha,
            patchHash: sha256(patch),
            patchPath: toPosix(path.relative(deps.runDir, patchCopy)),
            changedFiles: policy.files.map((f) => f.path),
            linesChanged: policy.linesChanged,
            policyViolations: [],
          };
          cand = advanceCandidate(cand, "replaying", "candidate committed; ready for independent replay", clock);
          keepWorktree = true;
          emit("repair.committed", "ok", { candidateId: req.candidateId, attempt: req.attempt, candidateSha, branch });
        }
      }
    }
  } catch (e) {
    const message = plainText(e instanceof Error ? e.message : String(e), 400);
    await cleanupWorktree();
    await removeWorktree(repoTop, baselineDir).catch(() => undefined);
    keepWorktree = false;
    retryable = false;
    try {
      cand = advanceCandidate(cand, "needs_human", e instanceof LeftoverEditorError ? message : `unexpected error: ${message}`, clock);
    } catch {
      /* already terminal or in a state that cannot move; keep the record as is */
    }
    cand = {
      ...cand,
      limitations: [...cand.limitations, limit(`Unexpected repair error: ${message}`, 500)],
      recommendedAction: "Inspect the repair evidence directory and retry manually.",
    };
    emit("repair.rejected", "failed", { candidateId: req.candidateId, attempt: req.attempt, reason: "error", error: message });
  }

  // --- always persist the latest candidate and the evidence of the latest attempt ---------------------
  const parsed = Candidate.parse(cand);
  writeAtomic(path.join(candidateDir, "candidate.json"), `${JSON.stringify(parsed, null, 2)}\n`);
  for (const name of ["request.md", "tirion-result.json", "patch.diff", "policy.json"]) {
    const from = path.join(evidenceDir, name);
    if (fs.existsSync(from)) writeAtomic(path.join(candidateDir, name), fs.readFileSync(from, "utf8"));
  }

  return { candidate: parsed, worktree: keepWorktree ? worktreeDir : null, retryable, tirion, policy, evidenceDir };
}
