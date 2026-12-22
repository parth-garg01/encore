import { GateEvidence, MAX_REPAIR_ATTEMPTS } from "@encore/contracts";
import type { Candidate } from "@encore/contracts";
import { advanceCandidate } from "./repair.ts";

export interface StepResult {
  candidate: Candidate;
  /** True when the coordinator may send follow-up feedback to Tirion (a second attempt is still in budget). */
  followUpAllowed: boolean;
}

/**
 * Record the Examiner's independent replay of a candidate (state `replaying`). All verdicts must be "pass" to move
 * on to the quality gate. A failed replay returns to `editing` only while the attempt budget allows; otherwise
 * the candidate goes to `needs_human`. Inconclusive or blocked replays never count as a pass.
 */
export function applyReplay(c: Candidate, verification: Candidate["verification"], clock: () => number = Date.now): StepResult {
  if (c.state !== "replaying") throw new Error(`replay results only apply in state replaying, not ${c.state}`);
  const withV: Candidate = { ...c, verification: [...c.verification, ...verification] };
  const ok = verification.length > 0 && verification.every((v) => v.verdict === "pass");
  if (ok) return { candidate: advanceCandidate(withV, "quality_pending", "independent replay passed", clock), followUpAllowed: false };
  const bad = verification.filter((v) => v.verdict !== "pass").map((v) => `${v.caseId}=${v.verdict}`);
  const reason = verification.length === 0 ? "no replay verdicts recorded" : `replay did not pass: ${bad.join(", ")}`;
  return stopOrRetry(withV, reason, clock);
}

/**
 * Record a quality-gate result for a candidate in `quality_pending` (T18). Only a `passed` gate for the exact
 * candidate SHA, with an all-pass independent replay, makes the candidate ready for review. Pending keeps waiting;
 * stale or a different revision is kept in history and re-checked for the right SHA; unavailable or unverified
 * delivers the patch for a human with the gate labelled as such (never approved); failed may trigger one follow-up.
 */
export function applyGate(c: Candidate, gateInput: GateEvidence, clock: () => number = Date.now): StepResult {
  if (c.state !== "quality_pending") throw new Error(`gate results only apply in state quality_pending, not ${c.state}`);
  const gate = GateEvidence.parse(gateInput);
  const withGate: Candidate = { ...c, gate, gateHistory: [...c.gateHistory, gate] };
  const sameRevision = c.candidateSha !== null && gate.revision === c.candidateSha;

  if (!sameRevision || gate.status === "stale") {
    // Belongs to another SHA: keep it as history only; the current gate stays as it was.
    return { candidate: { ...withGate, gate: c.gate }, followUpAllowed: false };
  }
  switch (gate.status) {
    case "pending":
      return { candidate: withGate, followUpAllowed: false };
    case "passed": {
      const replayOk = c.verification.length > 0 && c.verification.every((v) => v.verdict === "pass");
      if (!replayOk) {
        return {
          candidate: {
            ...advanceCandidate(withGate, "needs_human", "quality gate passed but no all-pass independent replay is recorded", clock),
            recommendedAction: "Replay the candidate independently before review.",
          },
          followUpAllowed: false,
        };
      }
      return {
        candidate: {
          ...advanceCandidate(withGate, "ready_for_review", `quality gate passed for ${gate.revision}`, clock),
          recommendedAction: "Review the patch, regression test and replay evidence; merge manually only if you agree.",
        },
        followUpAllowed: false,
      };
    }
    case "failed":
      return stopOrRetry(withGate, `quality gate failed for ${gate.revision}: ${gate.detail}`, clock);
    case "unavailable":
    case "unverified":
      return {
        candidate: {
          ...advanceCandidate(withGate, "needs_human", `quality gate ${gate.status}: ${gate.detail}`, clock),
          limitations: [...withGate.limitations, `Quality gate ${gate.status}; this patch is not approved.`],
          recommendedAction: `Review the local patch by hand; its quality gate is ${gate.status}.`,
        },
        followUpAllowed: false,
      };
  }
  throw new Error(`unhandled gate status ${String(gate.status)}`);
}

function stopOrRetry(c: Candidate, reason: string, clock: () => number): StepResult {
  if (c.attempt < MAX_REPAIR_ATTEMPTS) {
    // The coordinator calls runRepair again with deps.previous = this candidate and the feedback as followUp;
    // runRepair performs the transition to `editing` for attempt + 1.
    return { candidate: { ...c, limitations: [...c.limitations, reason.slice(0, 500)] }, followUpAllowed: true };
  }
  return {
    candidate: {
      ...advanceCandidate(c, "needs_human", `${reason}; attempt budget exhausted`, clock),
      recommendedAction: "Inspect the evidence; automated repair attempts are exhausted.",
    },
    followUpAllowed: false,
  };
}
