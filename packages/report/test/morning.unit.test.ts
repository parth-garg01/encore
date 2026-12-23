import { describe, expect, it } from "vitest";
import type { RunSnapshot } from "@encore/contracts";
import { buildMorningNote, buildReport, renderMorning, renderMorningHtml, renderMorningMarkdown } from "../src/index.ts";
import {
  allClearSnapshot,
  defectSnapshot,
  emptySnapshot,
  fixtureSnapshot,
  makeCandidate,
  makeEvent,
  makeFinding,
  makeGate,
  makeObservation,
  partialSnapshot,
} from "./fixtures.ts";

function note(s: RunSnapshot) {
  return buildMorningNote(s, buildReport(s));
}

describe("morning note", () => {
  it("never calls a patch finished without a passing gate", () => {
    const base = defectSnapshot();
    const id = base.findings[0]?.findingId as string;
    const waiting = makeCandidate("cand_20261221T120700Z_aaaa01", id, {
      state: "quality_pending",
      gate: makeGate({ status: "unavailable", analysisId: null, url: null }),
    });
    const n = note({ ...base, candidates: [waiting] });
    expect(n.lead).toContain("nothing is ready to merge");
    expect(n.fixed.join(" ")).toContain("I count zero finished repairs");
    expect(n.needsYou.join(" ")).toContain("Do not merge the waiting patch yet");
    expect(n.patches[0]).toMatchObject({ gate: "unavailable", prUrl: null });
  });

  it("asks for a decision on a verified patch, links its pull request, and says that nothing was merged", () => {
    const base = defectSnapshot();
    const id = base.findings[0]?.findingId as string;
    const pr = "https://github.com/example/repo/pull/7";
    const s = { ...base, candidates: [makeCandidate("cand_20261221T120700Z_aaaa01", id, { prUrl: pr })] };
    const n = note(s);
    expect(n.lead).toContain("1 patch is ready for you");
    expect(n.fixed.join(" ")).toContain("I merged nothing");
    expect(n.fixed[0]).toBe("Tirion wrote 1 patch. It survived the same crash when I replayed it.");
    expect(n.needsYou[0]).toBe("Read 1 patch and decide whether to merge.");
    expect(renderMorningMarkdown(n, "../run")).toContain(`[diff](../run/patches/fix-1.patch) · [pull request](${pr})`);
    expect(renderMorningHtml(n)).toContain(`href="${pr}"`);
  });

  it("counts worker crashes and the money taken twice, from the original code only", () => {
    const base = defectSnapshot();
    const c = base.cases[0];
    const order = c?.inputs[0];
    if (!c || !order) throw new Error("the fixture needs a case with an order");
    const counts = [{ orderId: order.orderId, charges: 3, successfulCharges: 3, orders: 1, receipts: 1, attempts: 2 }];
    const s: RunSnapshot = {
      ...base,
      observations: [
        makeObservation(1, "fail", { caseId: c.caseId, kind: "exercise", revision: "baseline", counts }),
        makeObservation(2, "fail", { caseId: c.caseId, kind: "control", revision: "baseline", counts }),
      ],
      events: [makeEvent(1, { action: "worker.stopped", elapsedMs: 0 }), makeEvent(2, { action: "worker.stopped", elapsedMs: 9e9 })],
    };
    const n = note(s);
    expect(n.lead).toContain("worker 2 times");
    expect(n.crashes.reduce((a, b) => a + b, 0)).toBe(2);
    expect(n.crashes.at(-1)).toBe(1);
    const rupees = `₹${Math.round((2 * order.amountPaise) / 100).toLocaleString("en-IN")}`;
    expect(n.broke.join(" ")).toContain(rupees);
    expect(renderMorning(s, buildReport(s)).speech).toContain(`${rupees.slice(1)} rupees`);
  });

  it("says that several findings with one broken rule are one weakness", () => {
    const base = defectSnapshot();
    const findings = [
      makeFinding("fnd_20261221T120500Z_aaaa01", "checkout:h1:charge:dup"),
      makeFinding("fnd_20261221T120500Z_aaaa02", "checkout:h2:charge:dup"),
    ];
    expect(note({ ...base, findings, candidates: [] }).broke.join(" ")).toContain("Expect one weakness, not 2");
    expect(note({ ...base, findings, candidates: [] }).needsYou.join(" ")).toContain("2 findings have no patch yet");
    expect(note({ ...base, findings, candidates: [] }).fixed).toEqual(["Nothing. I have no patch for you."]);
  });

  it("owns up to cases that its own lab spoiled, to rejected patches and to restarts", () => {
    const base = defectSnapshot();
    const id = base.findings[0]?.findingId as string;
    const lab = { from: "exercising", to: "blocked", at: "2026-12-21T12:00:00Z", reason: "lab blocked: no barrier", attempt: 1 };
    const cases = base.cases.map((c) => (c.phase === "blocked" ? { ...c, transitions: [lab] } : c)) as RunSnapshot["cases"];
    const blocked = cases.filter((c) => c.phase === "blocked").length;
    const s: RunSnapshot = {
      ...base,
      cases,
      candidates: [
        makeCandidate("cand_20261221T120700Z_aaaa01", id, { state: "rejected" }),
        makeCandidate("cand_20261221T120700Z_aaaa02", id, { state: "needs_human" }),
      ],
      counters: { ...base.counters, resumes: 1 },
    };
    const wrong = note(s).wentWrong.join(" ");
    expect(wrong).toContain(`My own test lab failed in ${blocked} case`);
    expect(wrong).toContain("threw away 1 patch");
    expect(wrong).toContain("restarted 1 time");
    expect(note(s).needsYou.join(" ")).toContain("Look at 1 repair I could not finish");
  });

  it("does not claim a clean night for an empty, unfinished or practice run", () => {
    expect(note(emptySnapshot()).broke).toEqual(["Nothing I can prove."]);
    expect(note(partialSnapshot()).wentWrong.join(" ")).toContain("did not finish");
    const practice = note(fixtureSnapshot());
    for (const text of [renderMorningMarkdown(practice), renderMorningHtml(practice)]) expect(text).toContain("This was not a real night");
    expect(note(allClearSnapshot()).broke.join(" ")).toContain("Nothing broke");
  });

  it("escapes text from the run in HTML", () => {
    const n = { ...note(defectSnapshot()), broke: ['<img src=x onerror="1">'] };
    expect(renderMorningHtml(n)).not.toContain("<img");
  });
});
