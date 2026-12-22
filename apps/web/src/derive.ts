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

const FINISHED_PHASES: readonly CaseRecord["phase"][] = ["passed", "reproduced", "inconclusive", "blocked"];

export function nightSentence(
  run: RunRecord | null,
  cases: readonly CaseRecord[],
  findings: readonly Finding[],
  candidates: readonly Candidate[],
): string {
  if (!run) return NO_RUNS_SENTENCE;
  const finished = cases.filter((c) => FINISHED_PHASES.includes(c.phase)).length;
  const waiting = candidates.filter((c) => c.state === "ready_for_review").length;
  const tail = `${plural(findings.length, "defect")} reproduced and ${plural(waiting, "repair")} waiting for your review`;
  if (run.status === "completed") {
    return `Overnight run ${run.runId} finished ${finished} of ${cases.length} cases, reproduced ${plural(findings.length, "defect")} and has ${plural(waiting, "repair")} waiting for your review.`;
  }
  return `Overnight run ${run.runId} is ${run.status} with ${finished} of ${cases.length} cases finished, ${tail}.`;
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
