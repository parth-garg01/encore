import { describe, expect, it } from "vitest";
import type { Candidate, GateEvidence } from "@encore/contracts";
import { advanceCandidate, applyGate, applyReplay, newCandidate } from "../src/index.ts";

const SHA_BASE = "a".repeat(40);
const SHA_CAND = "b".repeat(40);
const SHA_MAIN = "c".repeat(40);
const clock = () => Date.parse("2026-12-22T05:00:00Z");
const CASE = "case_20261222T050000Z_v001";

function replaying(attempt = 1): Candidate {
  let c = newCandidate(
    {
      runId: "run_20261222T050000Z_v001",
      findingId: "fnd_20261222T050000Z_v001",
      candidateId: "cand_20261222T050000Z_v001",
      attempt: 1,
      baseSha: SHA_BASE,
      repoRoot: "/x",
      sandboxRoot: "/y",
      editablePaths: ["src/worker.ts"],
      protectedPaths: [],
      evidencePacket: "x",
      timeoutS: 60,
    },
    clock,
  );
  c = advanceCandidate(c, "editing", "start", clock);
  c = advanceCandidate({ ...c, candidateSha: SHA_CAND, branch: "encore/repair/x/a1" }, "replaying", "committed", clock);
  if (attempt === 2) {
    c = advanceCandidate(c, "editing", "follow-up", clock);
    c = advanceCandidate(c, "replaying", "committed again", clock);
  }
  return c;
}

function gate(status: GateEvidence["status"], revision: string | null = SHA_CAND): GateEvidence {
  return {
    status,
    revision,
    projectKey: "p",
    branch: "encore/repair/x/a1",
    pullRequest: null,
    analysisId: status === "pending" ? null : "AX1",
    url: null,
    conditions: [],
    issues: [],
    checkedAt: "2026-12-22T05:00:00.000Z",
    detail: status,
  };
}

const pass = [{ caseId: CASE, verdict: "pass" as const }];

describe("applyReplay", () => {
  it("all-pass replay moves to quality_pending", () => {
    const r = applyReplay(replaying(), pass, clock);
    expect(r.candidate.state).toBe("quality_pending");
    expect(r.candidate.verification).toEqual([{ ...pass[0], attempt: 1 }]);
  });
  it("a failed or inconclusive replay allows one follow-up on attempt 1", () => {
    const r = applyReplay(replaying(), [{ caseId: CASE, verdict: "inconclusive" }], clock);
    expect(r.candidate.state).toBe("replaying");
    expect(r.followUpAllowed).toBe(true);
  });
  it("a failed replay on attempt 2 goes to needs_human", () => {
    const r = applyReplay(replaying(2), [{ caseId: CASE, verdict: "fail" }], clock);
    expect(r.candidate.state).toBe("needs_human");
    expect(r.followUpAllowed).toBe(false);
  });
  it("no verdicts is not a pass", () => {
    expect(applyReplay(replaying(), [], clock).candidate.state).not.toBe("quality_pending");
  });
});

describe("applyGate (T18)", () => {
  const pending = () => applyReplay(replaying(), pass, clock).candidate;

  it("only a passed gate for the exact candidate SHA makes it ready for review", () => {
    const r = applyGate(pending(), gate("passed"), clock);
    expect(r.candidate.state).toBe("ready_for_review");
    expect(r.candidate.gate?.revision).toBe(SHA_CAND);
  });
  it("a passing main branch (another SHA) never certifies the candidate", () => {
    const r = applyGate(pending(), gate("passed", SHA_MAIN), clock);
    expect(r.candidate.state).toBe("quality_pending");
    expect(r.candidate.gate).toBeNull();
    expect(r.candidate.gateHistory).toHaveLength(1);
  });
  it("stale and pending keep waiting", () => {
    expect(applyGate(pending(), gate("stale"), clock).candidate.state).toBe("quality_pending");
    expect(applyGate(pending(), gate("pending"), clock).candidate.state).toBe("quality_pending");
  });
  it("unavailable and unverified go to a human and are labelled, never approved", () => {
    for (const s of ["unavailable", "unverified"] as const) {
      const r = applyGate(pending(), gate(s), clock);
      expect(r.candidate.state).toBe("needs_human");
      expect(r.candidate.limitations.join(" ")).toContain(`Quality gate ${s}`);
    }
  });
  it("a failed gate allows one follow-up, then needs_human", () => {
    const first = applyGate(pending(), gate("failed"), clock);
    expect(first.candidate.state).toBe("quality_pending");
    expect(first.followUpAllowed).toBe(true);
    const second = applyGate(applyReplay(replaying(2), pass, clock).candidate, gate("failed"), clock);
    expect(second.candidate.state).toBe("needs_human");
  });
  it("a repair that passes on its second attempt is ready, with the failed attempt kept (D-024)", () => {
    let c = applyReplay(replaying(), [{ caseId: CASE, verdict: "fail" }], clock).candidate;
    c = advanceCandidate(advanceCandidate(c, "editing", "follow-up", clock), "replaying", "committed again", clock);
    const r = applyGate(applyReplay(c, pass, clock).candidate, gate("passed"), clock);
    expect(r.candidate.state).toBe("ready_for_review");
    expect(r.candidate.verification).toEqual([
      { caseId: CASE, attempt: 1, verdict: "fail" },
      { caseId: CASE, attempt: 2, verdict: "pass" },
    ]);
  });
  it("a replay that passed only on the first attempt does not certify the second (D-024)", () => {
    const c: Candidate = { ...pending(), attempt: 2 };
    expect(applyGate(c, gate("passed"), clock).candidate.state).toBe("needs_human");
  });
  it("a passed gate without an all-pass replay is not ready", () => {
    const c: Candidate = { ...pending(), verification: [] };
    expect(applyGate(c, gate("passed"), clock).candidate.state).toBe("needs_human");
  });
  it("rejects results in the wrong state", () => {
    expect(() => applyGate(replaying(), gate("passed"), clock)).toThrow();
    expect(() => applyReplay(pending(), pass, clock)).toThrow();
  });
});
