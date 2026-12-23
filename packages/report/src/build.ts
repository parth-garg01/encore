import { ATTRIBUTION, ReportRecord, SCHEMA_VERSION, finalReplayPassed } from "@encore/contracts";
import type { Candidate, EventRecord, Finding, GateEvidence, RunSnapshot } from "@encore/contracts";

const TERMINAL_PHASES = new Set(["passed", "reproduced", "inconclusive", "blocked"]);
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const UNSETTLED_GATES = new Set(["pending", "unavailable", "stale", "unverified"]);

type Totals = ReportRecord["totals"];

function byKey<T>(items: readonly T[], key: (t: T) => string): T[] {
  return [...items].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}

export function isVerified(c: Candidate): boolean {
  return c.state === "ready_for_review" && c.gate?.status === "passed" && finalReplayPassed(c);
}

/** Relative, non-traversing paths only. */
function safeRelativePath(p: string): boolean {
  if (p.length === 0) return false;
  if (p.startsWith("/") || p.startsWith("\\") || /^[A-Za-z]:/.test(p) || p.startsWith("~")) return false;
  return !p.split(/[\\/]/).includes("..");
}

const ACTION_LIMIT = 500;

/** A next action is one summary line, so long text is cut there. The sections below hold the full text. */
function fitAction(text: string): string {
  if (text.length <= ACTION_LIMIT) return text;
  // Do not leave half of a surrogate pair at the cut.
  return `${text.slice(0, ACTION_LIMIT - 3).replace(/[\uD800-\uDBFF]$/, "")}...`;
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

function lastEventAt(events: readonly EventRecord[]): string | null {
  let best: EventRecord | null = null;
  for (const e of events) if (best === null || e.seq > best.seq) best = e;
  return best?.at ?? null;
}

/** Only a passed case shows that a defect is absent: a blocked or inconclusive case shows nothing (D-016). */
function cleanHeadline(t: Totals): string {
  const finished = `Encore finished ${t.casesFinished} of ${t.casesPlanned} planned cases`;
  const without = `(${t.casesBlocked} blocked, ${t.casesInconclusive} inconclusive)`;
  if (t.casesFinished === 0) return `${finished}, so there is no result yet.`;
  if (t.casesPassed === 0) return `${finished}, but none gave a valid result ${without}, so this run cannot rule out defects.`;
  if (t.casesPassed < t.casesFinished) return `${finished}; ${t.casesPassed} gave a valid result and showed no defects ${without}.`;
  return t.casesFinished === t.casesPlanned
    ? `Encore finished ${t.casesFinished} ${plural(t.casesFinished, "case", "cases")} and found no defects.`
    : `${finished} and found no defects so far.`;
}

/** The "What broke" text of a report without findings. It must make the same claim as the headline. */
export function noFindingsText(t: Totals): string {
  if (t.failedAttempts > 0)
    return `${t.failedAttempts} failed ${plural(t.failedAttempts, "attempt was", "attempts were")} recorded, but no distinct finding.`;
  if (t.casesPlanned === 0) return "No cases ran, so nothing was checked.";
  if (t.casesFinished === 0) return "No case has finished, so there is no result yet.";
  if (t.casesPassed === 0) return "No case gave a valid result, so defects cannot be ruled out.";
  const without = t.casesFinished - t.casesPassed;
  if (without === 0) return "No defects were found.";
  return `No defects were found in the ${t.casesPassed} ${plural(t.casesPassed, "case", "cases")} that gave a valid result. ${without} ${plural(without, "case", "cases")} gave none.`;
}

function buildHeadline(t: Totals, partial: boolean, fixture: boolean): string {
  let s: string;
  if (t.casesPlanned === 0) {
    s = "No cases ran in this run, so there is nothing to report yet.";
  } else if (t.distinctFindings === 0 && t.failedAttempts === 0) {
    s = cleanHeadline(t);
  } else if (t.distinctFindings === 0) {
    s = `Encore finished ${t.casesFinished} of ${t.casesPlanned} planned cases and recorded ${t.failedAttempts} failed ${plural(t.failedAttempts, "attempt", "attempts")} without a distinct finding.`;
  } else {
    const repair =
      t.verifiedRepairs > 0
        ? `${t.verifiedRepairs} ${plural(t.verifiedRepairs, "repair is", "repairs are")} ready for review.`
        : "no repair is ready for review.";
    s = `Encore finished ${t.casesFinished} of ${t.casesPlanned} planned cases and found ${t.distinctFindings} distinct ${plural(
      t.distinctFindings,
      "defect",
      "defects",
    )} (${t.failedAttempts} failed ${plural(t.failedAttempts, "attempt", "attempts")}); ${repair}`;
  }
  if (partial) s += " This report is partial.";
  return fixture ? `[fixture] ${s}` : s;
}

function buildEvidence(snapshot: RunSnapshot, findings: Finding[], candidates: Candidate[]): ReportRecord["evidence"] {
  const out: ReportRecord["evidence"] = [
    { label: "Event log", path: "events.jsonl", digest: null },
    { label: "Run manifest", path: "manifest.json", digest: null },
  ];
  const seen = new Set<string>(out.map((e) => `${e.label}\u0000${e.path}`));
  const add = (label: string, p: string, digest: string | null): void => {
    if (!safeRelativePath(p)) return;
    const key = `${label}\u0000${p}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ label, path: p, digest: digest !== null && DIGEST_RE.test(digest) ? digest : null });
  };
  for (const f of findings) for (const p of f.evidencePaths) add(`Finding ${f.findingId} evidence`, p, null);
  for (const c of candidates) if (c.patchPath !== null) add(`Patch for ${c.candidateId}`, c.patchPath, c.patchHash);
  for (const cp of [...snapshot.checkpoints].sort((a, b) => a.generation - b.generation)) {
    add(`Checkpoint ${cp.generation}`, `checkpoints/gen-${cp.generation}.json`, cp.digest);
  }
  return out;
}

function buildQualityEvidence(candidates: Candidate[]): GateEvidence[] {
  const out: GateEvidence[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    const all = [...(c.gate ? [c.gate] : []), ...c.gateHistory];
    for (const g of all) {
      const key = [g.analysisId ?? "", g.revision ?? "", g.status, g.checkedAt].join("\u0000");
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(g);
    }
  }
  return out;
}

function buildNextActions(
  partial: boolean,
  findings: Finding[],
  candidates: Candidate[],
  capabilities: RunSnapshot["capabilities"],
  withoutResult: number,
): string[] {
  const actions: string[] = [];
  for (const c of candidates) {
    if (!isVerified(c)) continue;
    const sha = c.candidateSha ? c.candidateSha.slice(0, 7) : "no sha";
    actions.push(`Review candidate ${c.candidateId} on branch ${c.branch ?? "(none)"} (${sha}) for ${c.findingId}.`);
  }
  const lastAttempt = new Map<string, number>();
  for (const c of candidates) lastAttempt.set(c.findingId, Math.max(lastAttempt.get(c.findingId) ?? 0, c.attempt));
  for (const c of candidates) {
    if ((c.state !== "needs_human" && c.state !== "rejected") || c.attempt !== lastAttempt.get(c.findingId)) continue;
    const why = c.limitations[0] ?? c.policyViolations[0] ?? "no reason recorded";
    actions.push(`Inspect rejected repair ${c.candidateId}: ${why}.`.replace(/\.\.$/, "."));
  }
  for (const cap of capabilities) {
    if (cap.status === "ready") continue;
    actions.push(`Enable ${cap.name}: ${(cap.fix ?? cap.detail).replace(/\.$/, "")}.`);
  }
  for (const c of candidates) {
    if (c.state === "rejected" || c.state === "needs_human") continue;
    const status = c.gate?.status ?? "unverified";
    if (UNSETTLED_GATES.has(status)) actions.push(`Quality gate for ${c.candidateId} is ${status}: do not treat it as approved.`);
  }
  const withCandidates = new Set(candidates.map((c) => c.findingId));
  for (const f of findings) {
    if (f.status === "open" && !withCandidates.has(f.findingId)) actions.push(`Decide how to repair ${f.findingId}.`);
  }
  if (partial) actions.push("Resume or finish the run before relying on these totals.");
  if (actions.length === 0)
    actions.push(
      withoutResult === 0
        ? "No action needed."
        : `Find out why ${withoutResult} ${plural(withoutResult, "case", "cases")} gave no valid result, then run ${plural(withoutResult, "it", "them")} again.`,
    );
  return actions.map(fitAction);
}

/** Pure and deterministic: the same snapshot always yields the same report. */
export function buildReport(snapshot: RunSnapshot): ReportRecord {
  const { run } = snapshot;
  const events = snapshot.events.filter((e) => !e.fixture);
  const hasFixture = snapshot.events.some((e) => e.fixture);
  const partial = run.status !== "completed" || run.endedAt === null;

  const findings = byKey(snapshot.findings, (f) => f.findingId);
  const candidates = byKey(snapshot.candidates, (c) => c.candidateId);
  const capabilities = byKey(snapshot.capabilities, (c) => c.name);

  const phaseCount = (phase: string): number => snapshot.cases.filter((c) => c.phase === phase).length;
  const fingerprintOf = new Map(findings.map((f) => [f.findingId, f.fingerprint]));
  const fingerprints = new Set(findings.map((f) => f.fingerprint));
  const repaired = new Set<string>();
  for (const c of candidates) {
    const fp = fingerprintOf.get(c.findingId);
    if (fp !== undefined && isVerified(c)) repaired.add(fp);
  }

  const totals: Totals = {
    casesPlanned: snapshot.cases.length,
    casesFinished: snapshot.cases.filter((c) => TERMINAL_PHASES.has(c.phase)).length,
    casesReproduced: phaseCount("reproduced"),
    casesPassed: phaseCount("passed"),
    casesInconclusive: phaseCount("inconclusive"),
    casesBlocked: phaseCount("blocked"),
    failedAttempts: snapshot.observations.filter((o) => o.verdict === "fail").length,
    distinctFindings: fingerprints.size,
    verifiedRepairs: candidates.filter(isVerified).length,
    rejectedRepairs: candidates.filter((c) => c.state === "rejected").length,
    unresolvedFailures: [...fingerprints].filter((fp) => !repaired.has(fp)).length,
    modelCalls: snapshot.counters.modelCalls,
    checkpoints: snapshot.checkpoints.length,
    resumes: snapshot.counters.resumes,
    reusedOperations: snapshot.counters.reusedOperations,
  };

  const activeIntervalMs = run.endedAt
    ? Math.max(0, Date.parse(run.endedAt) - Date.parse(run.startedAt))
    : events.reduce((max, e) => Math.max(max, e.elapsedMs), 0);

  const report = {
    schemaVersion: SCHEMA_VERSION,
    runId: run.runId,
    at: run.endedAt ?? lastEventAt(events) ?? run.startedAt,
    correlationId: run.runId,
    partial,
    title: `Encore morning report · ${run.target} · ${run.runId}`,
    headline: buildHeadline(totals, partial, hasFixture),
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    activeIntervalMs,
    sourceSha: run.baseSha,
    modelProfile: run.modelProfile,
    qualifying: run.qualifying && !hasFixture,
    totals,
    findings,
    candidates,
    capabilities,
    qualityEvidence: buildQualityEvidence(candidates),
    nextActions: buildNextActions(partial, findings, candidates, capabilities, totals.casesBlocked + totals.casesInconclusive),
    attribution: ATTRIBUTION,
    evidence: buildEvidence(snapshot, findings, candidates),
  };
  return ReportRecord.parse(report);
}

/** The totals object as a flat record, used to check that every format shows the same numbers. */
export function businessTotals(report: ReportRecord): Record<string, number> {
  return { ...report.totals };
}
