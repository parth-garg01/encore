import path from "node:path";
import { CandidateId } from "@encore/contracts";
import type { Candidate, Finding, Observation } from "@encore/contracts";
import { writeFileAtomic } from "./pending-store.ts";

export interface EffectTotals {
  charges: number;
  orders: number;
  receipts: number;
}

export interface ReviewPackage {
  findingId: string;
  candidateId: string;
  commitSha: string | null;
  branch: string | null;
  patchPath: string | null;
  patchHash: string | null;
  replayCommand: string;
  candidateReplayCommand: string;
  beforeAfter: Array<{ orderId: string; before: EffectTotals | null; after: EffectTotals | null }>;
  regressionTestPath: string | null;
  regressionResult: { failsOnBaseline: boolean | null; passesOnCandidate: boolean | null };
  qualityStatus: string;
  qualityUrl: string | null;
  unresolvedRisks: string[];
  recommendedAction: string;
}

function latest(list: Observation[]): Observation | null {
  let best: Observation | null = null;
  for (const o of list) {
    if (best === null || Date.parse(o.at) >= Date.parse(best.at)) best = o;
  }
  return best;
}

function totals(o: Observation | null, orderId: string): EffectTotals | null {
  const c = o?.counts.find((x) => x.orderId === orderId);
  return c ? { charges: c.charges, orders: c.orders, receipts: c.receipts } : null;
}

function candidateCommand(cmd: string): string {
  return cmd.includes("--revision baseline") ? cmd.replace("--revision baseline", "--revision candidate") : `${cmd} --revision candidate`;
}

export function buildReviewPackage(input: { finding: Finding; candidate: Candidate; observations: Observation[] }): ReviewPackage {
  const { finding, candidate, observations } = input;
  const findingCases = new Set<string>([finding.caseId, ...finding.reproductionCaseIds]);
  const candidateCases = new Set<string>([...findingCases, ...candidate.verification.map((v) => v.caseId)]);

  const before = latest(observations.filter((o) => o.revision === "baseline" && o.verdict === "fail" && findingCases.has(o.caseId)));
  const after = latest(observations.filter((o) => o.revision === "candidate" && o.kind === "replay" && candidateCases.has(o.caseId)));

  const orderIds: string[] = [];
  for (const o of [before, after]) {
    for (const c of o?.counts ?? []) if (!orderIds.includes(c.orderId)) orderIds.push(c.orderId);
  }

  const gateStatus = candidate.gate?.status ?? "unavailable";
  const risks = [...candidate.limitations, ...candidate.policyViolations];
  if (gateStatus !== "passed") risks.push(`Quality gate is ${gateStatus}; not approved.`);
  if (after === null) risks.push("No independent candidate replay recorded.");

  const recommendedAction =
    candidate.recommendedAction ??
    (candidate.state === "ready_for_review"
      ? "Review the patch and regression test, then decide whether to merge manually."
      : "Do not merge; see unresolved risks.");

  return {
    findingId: finding.findingId,
    candidateId: candidate.candidateId,
    commitSha: candidate.candidateSha,
    branch: candidate.branch,
    patchPath: candidate.patchPath,
    patchHash: candidate.patchHash,
    replayCommand: finding.replayCommand,
    candidateReplayCommand: candidateCommand(finding.replayCommand),
    beforeAfter: orderIds.map((orderId) => ({ orderId, before: totals(before, orderId), after: totals(after, orderId) })),
    regressionTestPath: candidate.regressionTest.path,
    regressionResult: {
      failsOnBaseline: candidate.regressionTest.failsOnBaseline,
      passesOnCandidate: candidate.regressionTest.passesOnCandidate,
    },
    qualityStatus: gateStatus,
    qualityUrl: candidate.gate?.url ?? null,
    unresolvedRisks: risks,
    recommendedAction,
  };
}

function cell(text: string): string {
  return text.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
}

function tri(v: boolean | null): string {
  return v === null ? "not recorded" : v ? "yes" : "no";
}

function counts(t: EffectTotals | null): string {
  return t ? `${t.charges} / ${t.orders} / ${t.receipts}` : "not recorded";
}

/** Markdown for the human reviewer. Table cells have `|` escaped. */
export function renderReviewMarkdown(p: ReviewPackage): string {
  const lines: string[] = [];
  lines.push(`# Review package: ${cell(p.findingId)}`, "");
  lines.push(`- Candidate: \`${p.candidateId}\``);
  lines.push(`- Branch: ${p.branch ? `\`${p.branch}\`` : "none"}`);
  lines.push(`- Commit SHA: ${p.commitSha ? `\`${p.commitSha}\`` : "none"}`);
  lines.push(`- Patch: ${p.patchPath ? `\`${p.patchPath}\`` : "none"}${p.patchHash ? ` (\`${p.patchHash}\`)` : ""}`);
  lines.push(`- Recommended action: ${p.recommendedAction}`, "");

  lines.push("## Before and after (charges / orders / receipts)", "");
  lines.push("| Order | Baseline | Candidate |", "| --- | --- | --- |");
  if (p.beforeAfter.length === 0) lines.push("| (no observations) | not recorded | not recorded |");
  for (const r of p.beforeAfter) lines.push(`| ${cell(r.orderId)} | ${cell(counts(r.before))} | ${cell(counts(r.after))} |`);
  lines.push("");

  lines.push(
    "## Replay",
    "",
    "Baseline:",
    "",
    "```sh",
    p.replayCommand,
    "```",
    "",
    "Candidate:",
    "",
    "```sh",
    p.candidateReplayCommand,
    "```",
    "",
  );

  lines.push("## Regression test", "");
  lines.push(`- Path: ${p.regressionTestPath ? `\`${p.regressionTestPath}\`` : "none"}`);
  lines.push(`- Fails on baseline: ${tri(p.regressionResult.failsOnBaseline)}`);
  lines.push(`- Passes on candidate: ${tri(p.regressionResult.passesOnCandidate)}`, "");

  lines.push("## Quality", "", `- Status: ${p.qualityStatus}`);
  lines.push(`- Link: ${p.qualityUrl ?? "none"}`, "");

  lines.push("## Unresolved risks", "");
  if (p.unresolvedRisks.length === 0) lines.push("None recorded.");
  for (const r of p.unresolvedRisks) lines.push(`- ${r.replace(/\r?\n/g, " ")}`);
  lines.push("");
  return lines.join("\n");
}

/** Writes review.json and review.md atomically under <runDir>/repairs/<candidateId>/. */
export function writeReviewPackage(runDir: string, p: ReviewPackage): { json: string; md: string } {
  const id = CandidateId.parse(p.candidateId);
  const dir = path.join(runDir, "repairs", id);
  const json = path.join(dir, "review.json");
  const md = path.join(dir, "review.md");
  writeFileAtomic(json, `${JSON.stringify(p, null, 2)}\n`);
  writeFileAtomic(md, renderReviewMarkdown(p));
  return { json, md };
}
