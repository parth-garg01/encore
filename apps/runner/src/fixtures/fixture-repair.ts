// FIXTURE: development/test only, never qualifying.
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ATTRIBUTION, nowIso, sha256, SCHEMA_VERSION } from "@encore/contracts";
import type { Candidate, GateEvidence, GateStatus, ReportRecord, RepairRequest, RepairResult, RunSnapshot } from "@encore/contracts";
import { writeFileAtomic } from "@encore/state";
import type { ReportDeps } from "../deps.ts";

export const fixture = true;

export interface FixtureRepairOptions {
  /** Attempt 1 produces a defective candidate: the replay on it fails (a marker file the fixture lab reads). */
  failFirstAttempt?: boolean;
}

/** FIXTURE ONLY: pretends to repair. Writes `<sandboxRoot>/candidate.json` and an empty worktree. */
export function createFixtureRepair(opts: FixtureRepairOptions = {}): (req: RepairRequest) => Promise<RepairResult> {
  return async (req) => {
    const worktree = join(req.sandboxRoot, "worktree");
    mkdirSync(worktree, { recursive: true });
    // One line per invocation, so that a test can see whether an interrupted repair was run again.
    appendFileSync(join(req.sandboxRoot, "calls.jsonl"), `${JSON.stringify({ attempt: req.attempt, pid: process.pid })}\n`);
    rmSync(join(worktree, "DEFECTIVE"), { force: true });
    if (opts.failFirstAttempt === true && req.attempt === 1) writeFileSync(join(worktree, "DEFECTIVE"), "fixture: defective candidate\n");
    const sha = createHash("sha256").update(`fixture:${req.candidateId}:${req.attempt}`).digest("hex").slice(0, 40);
    const patch = `FIXTURE patch for ${req.candidateId} attempt ${req.attempt}\n`;
    writeFileAtomic(join(req.sandboxRoot, "patch.diff"), patch);
    const at = nowIso();
    const candidate: Candidate = {
      schemaVersion: SCHEMA_VERSION,
      runId: req.runId,
      at,
      correlationId: req.candidateId,
      candidateId: req.candidateId,
      findingId: req.findingId,
      attempt: req.attempt === 2 ? 2 : 1,
      state: "editing",
      transitions: [],
      parentSha: req.baseSha,
      candidateSha: sha,
      branch: `encore/fixture-${req.candidateId}`.slice(0, 120),
      patchHash: sha256(patch),
      patchPath: `repairs/${req.candidateId}/patch.diff`,
      changedFiles: req.editablePaths.slice(0, 1),
      linesChanged: 4,
      editor: {
        tool: "tirion",
        sessionId: "fixture",
        exitCode: 0,
        outcome: "fixture",
        durationMs: 0,
        summary: "FIXTURE repair, no code was edited",
      },
      policyViolations: [],
      regressionTest: { path: null, failsOnBaseline: null, passesOnCandidate: null },
      verification: [],
      gate: null,
      gateHistory: [],
      prUrl: null,
      limitations: ["fixture repair"],
      recommendedAction: null,
    };
    writeFileAtomic(join(req.sandboxRoot, "candidate.json"), `${JSON.stringify(candidate, null, 2)}\n`);
    return { candidate, worktree };
  };
}

/** FIXTURE ONLY: a quality gate that always answers with `status`. */
export function createFixtureGate(status: GateStatus = "unverified"): (candidate: Candidate) => Promise<GateEvidence> {
  return async (candidate) => ({
    status,
    revision: candidate.candidateSha,
    projectKey: null,
    branch: candidate.branch,
    pullRequest: null,
    analysisId: null,
    url: null,
    conditions: [],
    issues: [],
    checkedAt: nowIso(),
    detail: `FIXTURE gate answered ${status}`,
  });
}

function buildReport(snapshot: RunSnapshot): ReportRecord {
  const { run, cases, observations, findings, candidates, counters } = snapshot;
  const terminal = (phase: string): boolean => ["passed", "reproduced", "inconclusive", "blocked"].includes(phase);
  const count = (phase: string): number => cases.filter((c) => c.phase === phase).length;
  const finished = cases.filter((c) => terminal(c.phase)).length;
  const verified = candidates.filter((c) => c.state === "ready_for_review");
  return {
    schemaVersion: SCHEMA_VERSION,
    runId: run.runId,
    at: run.endedAt ?? run.startedAt,
    correlationId: run.runId,
    partial: run.status !== "completed",
    title: "Encore morning report (fixture renderer)",
    headline: `FIXTURE: ${finished} of ${cases.length} cases finished, ${findings.length} distinct finding(s)`,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    activeIntervalMs: snapshot.events.at(-1)?.elapsedMs ?? 0,
    sourceSha: run.baseSha,
    modelProfile: run.modelProfile,
    qualifying: run.qualifying,
    totals: {
      casesPlanned: cases.length,
      casesFinished: finished,
      casesReproduced: count("reproduced"),
      casesPassed: count("passed"),
      casesInconclusive: count("inconclusive"),
      casesBlocked: count("blocked"),
      failedAttempts: observations.filter((o) => o.verdict === "fail").length,
      distinctFindings: findings.length,
      verifiedRepairs: verified.length,
      rejectedRepairs: candidates.filter((c) => c.state === "rejected").length,
      unresolvedFailures: findings.filter((f) => f.status !== "repaired").length,
      modelCalls: counters.modelCalls,
      checkpoints: snapshot.checkpoints.length,
      resumes: counters.resumes,
      reusedOperations: counters.reusedOperations,
    },
    findings,
    candidates,
    capabilities: snapshot.capabilities,
    qualityEvidence: candidates.flatMap((c) => (c.gate ? [c.gate] : [])),
    nextActions: findings.filter((f) => f.status !== "repaired").map((f) => `Review finding ${f.findingId}`),
    attribution: ATTRIBUTION,
    evidence: cases.map((c) => ({ label: `${c.caseId} ${c.phase}`, path: `cases/${c.caseId}`, digest: null })),
  };
}

/** FIXTURE ONLY: a minimal report builder and renderers. Totals come from the snapshot alone. */
export function createFixtureReport(): ReportDeps {
  return {
    buildReport,
    renderJson: (r) => `${JSON.stringify(r, null, 2)}\n`,
    renderMarkdown(r) {
      const lines = [
        `# ${r.title}`,
        "",
        `FIXTURE: ${r.headline}`,
        "",
        r.partial ? "This report is partial." : "This report is complete.",
        "",
        "## Cases",
        "",
      ];
      for (const e of r.evidence) lines.push(`- ${e.label}`);
      lines.push("", "## Totals", "", "```json", JSON.stringify(r.totals, null, 2), "```", "", r.attribution, "");
      return lines.join("\n");
    },
    renderHtml: (r) =>
      `<!doctype html><html><head><meta charset="utf-8"><title>${r.title}</title></head><body><h1>${r.title}</h1><p>FIXTURE: ${r.headline}</p></body></html>\n`,
  };
}
