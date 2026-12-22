import type { Candidate, CaseRecord, EventRecord, Finding, RunRecord } from "@encore/contracts";
import { formatElapsed, formatUtc, plural, statusLabel } from "./format.ts";
import type { ConnectionState } from "./api.ts";

export const NO_RUNS_SENTENCE = "No runs yet. Start one with npm run encore -- run --target checkout --profile smoke.";

export const isTerminalStatus = (status: RunRecord["status"]): boolean =>
  status === "completed" || status === "failed" || status === "stopped";

export function isFixtureRun(runId: string, events: readonly EventRecord[]): boolean {
  return runId.includes("fixture") || events.some((e) => e.fixture);
}

export const connectionText = (s: ConnectionState): string => {
  switch (s) {
    case "live":
      return "Live";
    case "reconnecting":
      return "Reconnecting…";
    case "polling":
      return "Polling";
    case "disconnected":
      return "Disconnected";
    case "historical":
      return "Historical";
    default:
      return "Connecting…";
  }
};

const RUN_NAMES: Record<RunRecord["profile"], string> = {
  smoke: "Smoke run",
  standard: "Standard run",
  overnight: "Overnight run",
  drill: "Drill run",
};

function caseCounts(cases: readonly CaseRecord[]) {
  const count = (phase: CaseRecord["phase"]): number => cases.filter((c) => c.phase === phase).length;
  const [passed, reproduced, blocked, inconclusive] = [count("passed"), count("reproduced"), count("blocked"), count("inconclusive")];
  const withoutResult = blocked + inconclusive;
  return {
    passed,
    reproduced,
    withoutResult,
    finished: passed + reproduced + withoutResult,
    reasons: `(${blocked} blocked, ${inconclusive} inconclusive)`,
  };
}

/** Makes the same claim as the report headline: only a passed case shows that a defect is absent (D-016). */
export function nightSentence(
  run: RunRecord | null,
  cases: readonly CaseRecord[],
  findings: readonly Finding[],
  candidates: readonly Candidate[],
): string {
  if (!run) return NO_RUNS_SENTENCE;
  const n = caseCounts(cases);
  const done = run.status === "completed";
  const name = `${RUN_NAMES[run.profile]} ${run.runId}`;
  if (cases.length === 0)
    return done
      ? `${name} finished without any cases, so nothing was checked.`
      : `${name} is ${run.status} with no cases yet, so there is no result yet.`;

  const progress = `${n.finished} of ${plural(cases.length, "case")}`;
  const out = [done ? `${name} finished ${progress}.` : `${name} is ${run.status} with ${progress} finished.`];
  const defects = new Set(findings.map((f) => f.fingerprint)).size;
  const waiting = candidates.filter((c) => c.state === "ready_for_review").length;
  if (defects > 0) out.push(`It reproduced ${plural(defects, "defect")} and has ${plural(waiting, "repair")} waiting for your review.`);
  else if (n.reproduced > 0) out.push(`${plural(n.reproduced, "case")} reproduced a failure, but no finding is recorded.`);
  else if (n.finished === 0) out.push("There is no result yet.");
  else if (n.passed === 0) return `${out[0]} No case gave a valid result ${n.reasons}, so this run cannot rule out defects.`;
  else if (n.withoutResult > 0) out.push(`The ${plural(n.passed, "case")} that passed showed no defects.`);
  else out.push(done ? "It found no defects." : "It found no defects so far.");
  if (n.withoutResult > 0) out.push(`${plural(n.withoutResult, "case")} gave no valid result ${n.reasons}.`);
  return out.join(" ");
}

/** An empty decision list must not hide that some cases showed nothing. */
export function noDecisionsText(cases: readonly CaseRecord[]): string {
  const n = caseCounts(cases);
  return n.withoutResult === 0
    ? "Nothing is waiting for you."
    : `No finding or repair is waiting for you, but ${plural(n.withoutResult, "case")} gave no valid result ${n.reasons}.`;
}

/** `CaseRecord.reason` says why the case was planned; only the move to `blocked` says why it stopped. */
export function blockedCaseText(c: CaseRecord): string {
  const why = c.transitions.findLast((t) => t.to === "blocked")?.reason;
  return `Case ${c.caseId} is blocked. ${why ? `Reason: ${why}` : "No reason is recorded."}`;
}

export type RunStateText = "Live" | "Historical" | "Crashed" | "Resumed" | "Partial" | "Completed" | "Blocked";

function lastInterruptionMarker(events: readonly EventRecord[]): "crashed" | "resumed" | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e && e.actor === "controller" && (e.status === "crashed" || e.status === "resumed")) return e.status;
  }
  return null;
}

export function runStateText(
  run: RunRecord,
  cases: readonly CaseRecord[],
  events: readonly EventRecord[],
  connection: ConnectionState,
): RunStateText {
  if (run.status === "completed") return "Completed";
  if (run.status === "failed" || run.status === "stopped") return connection === "historical" ? "Historical" : "Partial";
  const marker = lastInterruptionMarker(events);
  if (run.status === "crashed" || marker === "crashed") return "Crashed";
  if (run.status === "resumed" || marker === "resumed") return "Resumed";
  if (cases.some((c) => c.phase === "blocked")) return "Blocked";
  return connection === "live" ? "Live" : "Partial";
}

export interface StateBannerInfo {
  tone: "orange" | "teal" | "muted" | "red";
  text: string;
}

export function stateBanner(state: RunStateText): StateBannerInfo {
  switch (state) {
    case "Crashed":
      return { tone: "orange", text: "Crashed — waiting for resume" };
    case "Resumed":
      return { tone: "teal", text: "Resumed — the run continued from its last checkpoint" };
    case "Blocked":
      return { tone: "red", text: "Blocked — at least one case could not run" };
    case "Completed":
      return { tone: "teal", text: "Completed" };
    default:
      return { tone: "muted", text: "Partial — run still in progress or stopped early" };
  }
}

export interface Decision {
  kind: "finding" | "candidate";
  id: string;
  findingId: string;
  label: string;
  detail: string;
}

/** Findings still needing a human look, and candidates that are ready for review or handed to a human. */
export function outstandingDecisions(findings: readonly Finding[], candidates: readonly Candidate[]): Decision[] {
  const out: Decision[] = [];
  for (const f of findings) {
    if (f.status === "repaired") continue;
    out.push({
      kind: "finding",
      id: f.findingId,
      findingId: f.findingId,
      label: `Finding ${f.findingId}`,
      detail: `${f.status} — ${f.summary}`,
    });
  }
  for (const c of candidates) {
    if (c.state !== "ready_for_review" && c.state !== "needs_human") continue;
    out.push({
      kind: "candidate",
      id: c.candidateId,
      findingId: c.findingId,
      label: `Candidate ${c.candidateId}`,
      detail: c.state === "ready_for_review" ? "ready for review" : "needs a human",
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Timeline helpers
// ---------------------------------------------------------------------------

export type LaneId = "scout" | "examiner" | "maintainer" | "controller";

export const laneOf = (actor: EventRecord["actor"]): LaneId =>
  actor === "scout" || actor === "examiner" || actor === "maintainer" ? actor : "controller";

export interface Interruption {
  crashed: EventRecord;
  resumed: EventRecord | null;
}

/** Pairs each controller `crashed` event with the next `resumed` event. */
export function findInterruptions(events: readonly EventRecord[]): Interruption[] {
  const out: Interruption[] = [];
  let open: Interruption | null = null;
  for (const e of events) {
    if (e.actor !== "controller") continue;
    if (e.status === "crashed" && !open) {
      open = { crashed: e, resumed: null };
      out.push(open);
    } else if (e.status === "resumed" && open) {
      open.resumed = e;
      open = null;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// "How this fix was verified"
// ---------------------------------------------------------------------------

export interface VerificationStep {
  key: string;
  label: string;
  status: string;
  timing: string;
  findingId: string;
  available: boolean;
}

function fromEvent(key: string, label: string, findingId: string, e: EventRecord | undefined): VerificationStep {
  if (!e) return { key, label, status: "unavailable", timing: "unavailable", findingId, available: false };
  return {
    key,
    label,
    status: `${e.action} — ${statusLabel(e.status)}`,
    timing: `${formatElapsed(e.elapsedMs)} into the run, ${formatUtc(e.at)}`,
    findingId,
    available: true,
  };
}

export function verificationSteps(
  findingId: string,
  candidates: readonly Candidate[],
  timeline: readonly EventRecord[],
): VerificationStep[] {
  const find = (pred: (e: EventRecord) => boolean) => timeline.find(pred);
  const awaiting = candidates.some((c) => c.state === "ready_for_review");
  return [
    fromEvent(
      "omega",
      "Omega decision",
      findingId,
      find((e) => e.actor === "maintainer"),
    ),
    fromEvent(
      "reproduction",
      "Reproduction",
      findingId,
      find((e) => e.action === "case.reproduced"),
    ),
    fromEvent(
      "tirion",
      "Tirion diff",
      findingId,
      find(
        (e) => e.actor === "tirion" || e.action.startsWith("tirion.") || e.action === "repair.committed" || e.action === "tirion.finished",
      ),
    ),
    fromEvent(
      "replay",
      "Independent replay",
      findingId,
      find((e) => e.action.includes("replay")),
    ),
    fromEvent(
      "quality",
      "Quality result",
      findingId,
      find((e) => e.actor === "sonar" || e.action.startsWith("gate.")),
    ),
    {
      key: "human",
      label: "Human review",
      status: awaiting ? "awaiting human review" : "not ready",
      timing: "unavailable",
      findingId,
      available: awaiting,
    },
  ];
}
