import { describe, expect, it } from "vitest";
import type { Candidate, CaseRecord, Finding, RunRecord } from "@encore/contracts";
import { blockedCaseText, nightSentence, noDecisionsText } from "../src/derive.ts";

const ID = "run_20261221T120000Z_test01";
const run = (over: Partial<RunRecord> = {}) => ({ runId: ID, profile: "overnight", status: "completed", ...over }) as RunRecord;
const cases = (...phases: CaseRecord["phase"][]) => phases.map((phase) => ({ phase }) as CaseRecord);
const findings = (...fingerprints: string[]) => fingerprints.map((fingerprint) => ({ fingerprint }) as Finding);
const ready = [{ state: "ready_for_review" } as Candidate];

describe("nightSentence", () => {
  it.each([
    ["smoke", "Smoke run"],
    ["standard", "Standard run"],
    ["overnight", "Overnight run"],
    ["drill", "Drill run"],
  ] as const)("names a %s run by its profile", (profile, name) => {
    expect(nightSentence(run({ profile }), cases("passed"), [], [])).toBe(`${name} ${ID} finished 1 of 1 case. It found no defects.`);
    expect(nightSentence(run({ profile, status: "running" }), cases("passed", "exercising"), [], [])).toBe(
      `${name} ${ID} is running with 1 of 2 cases finished. It found no defects so far.`,
    );
  });

  it.each([
    [cases("blocked", "blocked"), "2 blocked, 0 inconclusive"],
    [cases("blocked", "inconclusive"), "1 blocked, 1 inconclusive"],
  ])("says that no case gave a valid result (D-016)", (list, counts) => {
    for (const status of ["completed", "stopped"] as const) {
      const text = nightSentence(run({ status }), list, [], []);
      expect(text).toContain(`No case gave a valid result (${counts}), so this run cannot rule out defects.`);
      expect(text).not.toMatch(/no defects|0 defects/i);
    }
  });

  it("limits the claim to the cases that passed", () => {
    expect(nightSentence(run(), cases("passed", "passed", "blocked"), [], [])).toBe(
      `Overnight run ${ID} finished 3 of 3 cases. The 2 cases that passed showed no defects. 1 case gave no valid result (1 blocked, 0 inconclusive).`,
    );
  });

  it("gives distinct defects, waiting repairs and the cases without a result", () => {
    expect(nightSentence(run(), cases("reproduced", "reproduced", "inconclusive"), findings("a", "a", "b"), ready)).toBe(
      `Overnight run ${ID} finished 3 of 3 cases. It reproduced 2 defects and has 1 repair waiting for your review. 1 case gave no valid result (0 blocked, 1 inconclusive).`,
    );
  });

  it("makes no claim without a finished case, or when a reproduced failure has no finding yet", () => {
    expect(nightSentence(run(), [], [], [])).toBe(`Overnight run ${ID} finished without any cases, so nothing was checked.`);
    expect(nightSentence(run({ status: "running" }), [], [], [])).toBe(
      `Overnight run ${ID} is running with no cases yet, so there is no result yet.`,
    );
    expect(nightSentence(run({ status: "running" }), cases("exercising"), [], [])).toBe(
      `Overnight run ${ID} is running with 0 of 1 case finished. There is no result yet.`,
    );
    expect(nightSentence(run({ status: "running" }), cases("reproduced", "passed"), [], [])).toBe(
      `Overnight run ${ID} is running with 2 of 2 cases finished. 1 case reproduced a failure, but no finding is recorded.`,
    );
  });
});

describe("noDecisionsText", () => {
  it("does not hide cases that gave no valid result", () => {
    expect(noDecisionsText(cases("passed"))).toBe("Nothing is waiting for you.");
    expect(noDecisionsText(cases("passed", "blocked", "inconclusive"))).toBe(
      "No finding or repair is waiting for you, but 2 cases gave no valid result (1 blocked, 1 inconclusive).",
    );
  });
});

describe("blockedCaseText", () => {
  const blocked = (...transitions: { to: string; reason: string }[]) =>
    ({ caseId: "case_0001", phase: "blocked", reason: "why the case was planned", transitions }) as unknown as CaseRecord;

  it("gives the reason of the move to blocked, not the reason for planning the case", () => {
    const text = blockedCaseText(
      blocked({ to: "control", reason: "start" }, { to: "blocked", reason: "no-fault control failed: worker did not start" }),
    );
    expect(text).toBe("Case case_0001 is blocked. Reason: no-fault control failed: worker did not start");
  });

  it("says so when no reason is recorded", () => {
    expect(blockedCaseText(blocked())).toBe("Case case_0001 is blocked. No reason is recorded.");
  });
});
