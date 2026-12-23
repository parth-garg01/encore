// FIXTURE: development/test only, never qualifying.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EventRecord } from "@encore/contracts";
import type { ModelProvider } from "@future-agi/omega-core";
import { PausedOperationError, createRun, journalKey, resumeRun, runJournaled, startRun } from "../src/index.ts";
import { H2_SINGLE, makeHarness, scriptedScout } from "./helpers/harness.ts";
import type { HarnessOptions } from "./helpers/harness.ts";

// Each test runs a whole coordinator pipeline (several Omega workflows and fixture lab runs), which takes
// 1-4 s alone and longer when vitest runs files in parallel; 5 s is too tight for that.
vi.setConfig({ testTimeout: 30_000 });

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "encore-runner-unit-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function run(opts: HarnessOptions = {}, limits: Parameters<typeof startRun>[0]["limits"] = {}) {
  const h = makeHarness(opts);
  const result = await startRun({ profile: "smoke", seed: 42, deps: h.deps, runsRoot: root, env: {}, limits });
  const events = result.store.events.after(0, 100_000);
  return { ...h, ...result, events };
}

const actions = (events: EventRecord[], action: string): EventRecord[] => events.filter((e) => e.action === action);

describe("coordinator with the policy model and fixture dependencies", () => {
  it("plans, examines, reproduces, repairs and reports a smoke run", async () => {
    const r = await run();
    const { store, events } = r;
    expect(r.status).toBe("completed");
    const run0 = store.runs.get();
    expect(run0?.qualifying).toBe(false);
    expect(run0?.status).toBe("completed");
    expect(run0?.endedAt).not.toBeNull();

    // Three cases, planned by the Scout through the policy provider.
    const cases = store.cases.list();
    expect(cases).toHaveLength(3);
    const plans = actions(events, "plan.proposed");
    expect(plans).toHaveLength(3);
    for (const p of plans) {
      expect(p.actor).toBe("scout");
      expect(p.detail["decidedBy"]).toBe("policy");
      expect(p.fixture).toBe(true);
    }

    // Every case walks the state machine with a reason at each step.
    for (const c of cases) {
      expect(c.transitions.map((t) => t.to)).toEqual(["control", "exercising", "checking", "reproduced"]);
      for (const t of c.transitions) expect(t.reason.length).toBeGreaterThan(0);
      expect(c.hook).toBe("H2");
    }

    // H2: one control and three exercise executions.
    const first = cases[0];
    if (!first) throw new Error("no case");
    const obs = store.observations.list(first.caseId);
    const baseline = obs.filter((o) => o.revision === "baseline");
    expect(baseline.filter((o) => o.kind === "control")).toHaveLength(1);
    expect(baseline.filter((o) => o.kind === "exercise").map((o) => o.attempt)).toEqual([1, 2, 3]);
    // The candidate is verified separately: the failing recipe and new inputs, each as a replay plus a no-fault control.
    const own = store.candidates
      .list()
      .find((x) => x.findingId === store.findings.list().find((f) => f.caseId === first.caseId)?.findingId);
    const onCandidate = obs.filter((o) => o.revision === "candidate" && o.sourceSha === own?.candidateSha);
    expect(onCandidate.map((o) => o.kind).sort()).toEqual(["control", "control", "replay", "replay"]);
    expect(onCandidate.every((o) => o.verdict === "pass")).toBe(true);
    const executions = readFileSync(join(r.runDir, "cases", first.caseId, "executions.jsonl"), "utf8")
      .trim()
      .split("\n");
    expect(executions).toHaveLength(4);
    const evidence = JSON.parse(readFileSync(join(r.runDir, "cases", first.caseId, "evidence.json"), "utf8")) as {
      verdict: string;
      analysis: unknown;
      findingId: string;
    };
    expect(evidence.verdict).toBe("reproduced");
    expect(evidence.analysis).not.toBeNull();
    expect(evidence.findingId).toMatch(/^fnd_/);

    // The Scout varied delivery, so each case has its own fingerprint: one finding and one candidate each.
    const findings = store.findings.list();
    expect(findings).toHaveLength(3);
    expect(new Set(findings.map((f) => f.fingerprint)).size).toBe(3);
    expect(actions(events, "finding.opened")).toHaveLength(3);
    expect(actions(events, "finding.duplicate")).toHaveLength(0);
    const candidates = store.candidates.list();
    expect(candidates).toHaveLength(3);
    for (const cand of candidates) {
      expect(cand.state).toBe("quality_pending");
      expect(cand.gate?.status).toBe("unverified");
      expect(cand.recommendedAction).toContain("unverified");
      expect(cand.verification.length).toBeGreaterThanOrEqual(2);
      expect(cand.verification.every((v) => v.attempt === 1 && v.verdict === "pass")).toBe(true);
    }
    expect(findings.every((f) => f.status === "repair-proposed")).toBe(true);
    expect(candidates.map((c) => c.state)).not.toContain("ready_for_review");

    // The reproduction case is the only lab input the fixture needed; the lab never ran more than 2 at once.
    expect(r.lab.stats.maxActive).toBeGreaterThanOrEqual(1);
    expect(r.lab.stats.maxActive).toBeLessThanOrEqual(2);

    // Report files.
    for (const f of ["report.json", "report.md", "report.html"]) expect(existsSync(join(r.runDir, f))).toBe(true);
    const md = readFileSync(join(r.runDir, "report.md"), "utf8");
    for (const c of cases) expect(md.split(c.caseId).length - 1).toBe(1);
    const report = JSON.parse(readFileSync(join(r.runDir, "report.json"), "utf8")) as {
      totals: Record<string, number>;
      qualifying: boolean;
    };
    expect(report.totals["casesPlanned"]).toBe(3);
    expect(report.totals["distinctFindings"]).toBe(3);
    expect(report.qualifying).toBe(false);

    // Events: strictly increasing, no gaps, and events.jsonl is identical to the database.
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    const lines = readFileSync(join(r.runDir, "events.jsonl"), "utf8").trim().split("\n");
    expect(lines.map((l) => JSON.parse(l) as EventRecord)).toEqual(events);
    expect(actions(events, "checkpoint.saved").length).toBeGreaterThan(0);
    expect(store.checkpoints.list().length).toBeGreaterThan(0);
  });

  it("records a monotonic clock in health ticks and the run's end, workload and interruptions in manifest.json", async () => {
    const h = makeHarness({ lab: { delayMs: 30 } });
    const r = await startRun({
      profile: "smoke",
      seed: 42,
      deps: h.deps,
      runsRoot: root,
      env: { ENCORE_HEALTH_INTERVAL_MS: "20" },
      limits: {},
    });
    const { store } = r;
    const events = store.events.after(0, 100_000);

    const ticks = actions(events, "health.tick");
    expect(ticks.length).toBeGreaterThan(0);
    let last = -1;
    for (const t of ticks) {
      expect(t.detail["monotonicMs"]).toEqual(expect.any(Number));
      expect(t.detail["controllerPid"]).toBe(process.pid);
      const mono = t.detail["monotonicMs"] as number;
      expect(mono).toBeGreaterThanOrEqual(last); // one controller process: the clock never goes back
      last = mono;
    }

    const run0 = store.runs.get();
    const manifest = JSON.parse(readFileSync(join(r.runDir, "manifest.json"), "utf8")) as Record<string, unknown>;
    expect(manifest["runId"]).toBe(r.runId); // existing fields are kept
    expect(manifest["seed"]).toBe(42);
    expect(manifest["endedAt"]).not.toBeNull();
    expect(manifest["endedAt"]).toBe(run0?.endedAt);
    expect(manifest["elapsedMs"]).toBeGreaterThanOrEqual(0);
    expect(manifest["elapsedMs"]).toBe(Date.parse(run0?.endedAt ?? "") - Date.parse(run0?.startedAt ?? ""));
    expect(manifest["workload"]).toEqual({
      cases: store.cases.list().length,
      labExecutions: store.observations.list().length,
      modelCalls: store.counters.get()["modelCalls"] ?? 0,
      repairAttempts: store.candidates.list().reduce((n, c) => n + c.attempt, 0),
    });
    expect((manifest["workload"] as { cases: number }).cases).toBe(3);
    expect(manifest["interruptions"]).toEqual({
      workerStops: actions(events, "worker.stopped").length,
      controllerResumes: store.counters.get()["resumes"] ?? 0,
    });
    expect((manifest["interruptions"] as { controllerResumes: number }).controllerResumes).toBe(0);
  });

  it("reaches ready_for_review when the quality gate passes", async () => {
    const r = await run({ gate: "passed" });
    const candidates = r.store.candidates.list();
    expect(candidates).toHaveLength(3);
    for (const cand of candidates) {
      expect(cand.state).toBe("ready_for_review");
      expect(cand.gate?.status).toBe("passed");
      expect(cand.gateHistory).toHaveLength(1);
    }
    expect(r.store.findings.list().every((f) => f.status === "repaired")).toBe(true);
    expect(r.store.runs.get()?.status).toBe("completed");
  });

  it("treats gate evidence for another revision as stale, never passed", async () => {
    const h = makeHarness();
    h.deps.gate = async (candidate) => ({
      status: "passed",
      revision: "f".repeat(40),
      projectKey: null,
      branch: candidate.branch,
      pullRequest: null,
      analysisId: null,
      url: null,
      conditions: [],
      issues: [],
      checkedAt: new Date().toISOString(),
      detail: "evidence for a different revision",
    });
    const result = await startRun({ profile: "smoke", seed: 42, deps: h.deps, runsRoot: root, env: {}, limits: { maxCases: 1 } });
    const cand = result.store.candidates.list()[0];
    expect(cand?.gate?.status).toBe("stale");
    expect(cand?.state).toBe("quality_pending");
  });

  it("deduplicates findings by fingerprint and creates one candidate per fingerprint", async () => {
    const r = await run({ scripted: scriptedScout(H2_SINGLE) });
    const { store, events } = r;
    expect(store.cases.list()).toHaveLength(3);
    expect(store.findings.list()).toHaveLength(1);
    expect(actions(events, "finding.opened")).toHaveLength(1);
    expect(actions(events, "finding.duplicate")).toHaveLength(2);
    expect(store.findings.list()[0]?.reproductionCaseIds).toHaveLength(3);
    expect(store.candidates.list()).toHaveLength(1);
    expect(r.repairCalls).toHaveLength(1);
    expect(store.runs.get()?.qualifying).toBe(false);
  });

  it("blocks every case and never repairs when the no-fault control is broken", async () => {
    const r = await run({ lab: { brokenControl: true } });
    const { store } = r;
    expect(r.status).toBe("completed");
    const cases = store.cases.list();
    expect(cases).toHaveLength(3);
    for (const c of cases) {
      expect(c.phase).toBe("blocked");
      expect(c.transitions.at(-1)?.reason).toContain("no-fault control failed");
    }
    expect(store.findings.list()).toHaveLength(0);
    expect(store.candidates.list()).toHaveLength(0);
    expect(r.repairCalls).toHaveLength(0);
    expect(store.observations.list().every((o) => o.kind === "control")).toBe(true);
  });

  it("never makes a third repair attempt: a failing gate gives attempt 2, then needs_human", async () => {
    const r = await run({ gate: "failed", scripted: scriptedScout(H2_SINGLE) });
    const { store } = r;
    expect(r.repairCalls.map((q) => q.attempt)).toEqual([1, 2]);
    const cand = store.candidates.list()[0];
    expect(store.candidates.list()).toHaveLength(1);
    expect(cand?.state).toBe("needs_human");
    expect(cand?.attempt).toBe(2);
    expect(cand?.gateHistory.map((g) => g.status)).toEqual(["failed", "failed"]);
    expect(store.findings.list()[0]?.status).toBe("needs-human");
    const keys = store.workflows
      .list()
      .map((w) => w.workflowKey)
      .filter((k) => k.startsWith("repair:"));
    expect(keys).toHaveLength(2);
    expect(keys.some((k) => k.endsWith(":3"))).toBe(false);
    // Attempt 2 got the failing evidence of attempt 1.
    expect(JSON.parse(r.repairCalls[1]?.evidencePacket ?? "{}") as { previousFailures: string[] }).toMatchObject({
      previousFailures: [expect.stringContaining("quality gate failed")],
    });
  });

  it("runs a second attempt when the replay fails on the first candidate", async () => {
    const r = await run({ failFirstAttempt: true, gate: "passed", scripted: scriptedScout(H2_SINGLE) }, { maxCases: 1 });
    const cand = r.store.candidates.list()[0];
    expect(r.repairCalls.map((q) => q.attempt)).toEqual([1, 2]);
    expect(cand?.state).toBe("ready_for_review");
    expect(cand?.attempt).toBe(2);
    expect(cand?.verification.map((v) => `${v.attempt} ${v.verdict}`)).toEqual(["1 fail", "1 fail", "2 pass", "2 pass"]);
  });

  it("records the candidate SHA, not the baseline SHA, on candidate replays and their controls", async () => {
    const h = makeHarness({ failFirstAttempt: true, gate: "passed", scripted: scriptedScout(H2_SINGLE) });
    const runCase = vi.spyOn(h.lab, "runCase");
    const r = await startRun({ profile: "smoke", seed: 42, deps: h.deps, runsRoot: root, env: {}, limits: { maxCases: 1 } });
    const baseSha = r.store.runs.get()?.baseSha;
    // One SHA per repair attempt; both attempts are replayed.
    const shas = actions(r.store.events.after(0, 100_000), "repair.completed").map((e) => e.detail["candidateSha"]);
    expect(new Set(shas).size).toBe(2);
    expect(shas).not.toContain(baseSha);
    // Two replay cases per attempt (new inputs and the original), each with a control.
    const expected = shas
      .flatMap((sha, i) => [`replay ${i + 1} ${String(sha)}`, `control ${i + 1} ${String(sha)}`])
      .flatMap((line) => [line, line])
      .sort();

    const passedToLab = runCase.mock.calls
      .map(([input]) => input)
      .filter((input) => input.caseRecord.revision === "candidate")
      .map((input) => `${input.kind} ${input.caseRecord.attempt} ${input.caseRecord.sourceSha}`);
    expect(passedToLab.sort()).toEqual(expected);

    const observations = r.store.observations.list();
    const recorded = observations.filter((o) => o.revision === "candidate").map((o) => `${o.kind} ${o.attempt} ${o.sourceSha}`);
    expect(recorded.sort()).toEqual(expected);
    expect(observations.filter((o) => o.revision === "baseline").every((o) => o.sourceSha === baseSha)).toBe(true);
  });

  it("asks for no second repair when the maintainer chooses needs-human for attempt 2 (D-019)", async () => {
    let maintainerCalls = 0;
    const scout = scriptedScout(H2_SINGLE);
    const h = makeHarness({
      failFirstAttempt: true,
      scripted: {
        ...scout,
        async generate(request) {
          if (request.agent?.id !== "maintainer") return scout.generate(request);
          maintainerCalls += 1;
          return {
            content: JSON.stringify({
              strategy: maintainerCalls === 1 ? "provider-idempotency-key" : "needs-human",
              rationale: maintainerCalls === 1 ? "make the charge safe to repeat" : "the defect is outside the editable files",
              filesToTouch: [],
              regressionTestIdea: "",
              risks: [],
            }),
          };
        },
      },
    });
    const requested: number[] = [];
    const repair = h.deps.repair;
    if (!repair) throw new Error("no repair");
    h.deps.repair = (req) => {
      requested.push(req.attempt);
      return repair(req);
    };
    const r = await startRun({ profile: "smoke", seed: 42, deps: h.deps, runsRoot: root, env: {}, limits: { maxCases: 1 } });

    expect(r.status).toBe("completed");
    expect(maintainerCalls).toBe(2);
    expect(requested).toEqual([1]);
    const cand = r.store.candidates.list()[0];
    expect(cand).toMatchObject({ state: "needs_human", attempt: 2 });
    expect(cand?.transitions.at(-1)?.reason).toContain("the defect is outside the editable files");
    expect(r.store.findings.list()[0]?.status).toBe("needs-human");
    const proposed = actions(r.store.events.after(0, 100_000), "repair.proposed");
    expect(proposed.map((e) => [e.status, e.detail["attempt"]])).toEqual([
      ["started", 1],
      ["blocked", 2],
    ]);
  });

  it("does not replay a candidate that has no commit: it goes to needs_human", async () => {
    const h = makeHarness({ scripted: scriptedScout(H2_SINGLE) });
    const repair = h.deps.repair;
    if (!repair) throw new Error("no repair");
    h.deps.repair = async (req) => {
      const result = await repair(req);
      return { ...result, candidate: { ...result.candidate, candidateSha: null } };
    };
    const runCase = vi.spyOn(h.lab, "runCase");
    const r = await startRun({ profile: "smoke", seed: 42, deps: h.deps, runsRoot: root, env: {}, limits: { maxCases: 1 } });

    expect(r.status).toBe("completed");
    const cand = r.store.candidates.list()[0];
    expect(cand?.state).toBe("needs_human");
    expect(cand?.transitions.at(-1)?.reason).toBe("candidate has no commit to replay");
    expect(r.store.findings.list()[0]?.status).toBe("needs-human");
    expect(runCase.mock.calls.filter(([input]) => input.caseRecord.revision === "candidate")).toHaveLength(0);
    expect(r.store.observations.list().filter((o) => o.revision === "candidate")).toHaveLength(0);
  });

  it("skips repair with an explicit event when the repair capability is missing", async () => {
    const r = await run({ repair: false });
    expect(r.store.candidates.list()).toHaveLength(0);
    expect(actions(r.events, "repair.skipped").length).toBeGreaterThan(0);
    expect(r.store.capabilities.list().find((c) => c.name === "repair")?.status).toBe("unavailable");
    expect(r.store.runs.get()?.status).toBe("completed");
  });

  it("applies backpressure: never more than maxWaitingCases planned-but-unexamined cases", async () => {
    const r = await run({ lab: { delayMs: 25 }, repair: false }, { maxCases: 6, maxWaitingCases: 2 });
    let waiting = 0;
    let peak = 0;
    for (const e of r.events) {
      if (e.action === "plan.proposed") waiting += 1;
      if (e.action === "case.control") waiting -= 1;
      peak = Math.max(peak, waiting);
    }
    expect(r.store.cases.list()).toHaveLength(6);
    expect(peak).toBe(2);
    expect(waiting).toBe(0);
  });

  it("never runs more than maxActiveLabs labs at once", async () => {
    const r = await run({ lab: { delayMs: 15 } }, { maxActiveLabs: 1 });
    expect(r.lab.stats.maxActive).toBe(1);
    expect(r.lab.stats.executions).toBe(r.store.counters.get()["labExecutions"]);
  });
});

describe("model budget and guarded fallback", () => {
  it("uses the model for the first call, then falls back with budget-exhausted and stays non-qualifying", async () => {
    const calls: string[] = [];
    const decision = { ...H2_SINGLE, hook: "H1", reason: "model chose H1" };
    const r = await run({ scripted: scriptedScout(decision, calls) }, { modelCallBudget: 1 });
    const plans = actions(r.events, "plan.proposed");
    expect(plans[0]?.detail["decidedBy"]).toBe("model");
    expect(plans[0]?.detail["hook"]).toBe("H1");
    for (const p of plans.slice(1)) {
      expect(p.detail["decidedBy"]).toBe("policy");
      expect(p.detail["fallbackReason"]).toBe("budget-exhausted");
    }
    expect(calls).toHaveLength(1);
    expect(r.store.counters.get()["modelCalls"]).toBe(1);
    expect(actions(r.events, "model.fallback").some((e) => e.detail["reason"] === "budget-exhausted")).toBe(true);
    expect(r.store.runs.get()?.qualifying).toBe(false);
    expect(r.status).toBe("completed");
  });

  it("falls back to policy after two invalid model answers and the run continues", async () => {
    const bad: ModelProvider = {
      id: "bad-json",
      supports: ["text"],
      async generate() {
        return { content: "this is not json" };
      },
    };
    const r = await run({ scripted: bad }, { maxCases: 1 });
    expect(actions(r.events, "model.invalid").length).toBeGreaterThanOrEqual(2);
    const fallback = actions(r.events, "model.fallback");
    expect(fallback.length).toBeGreaterThanOrEqual(1);
    expect(fallback[0]?.detail["reason"]).toBe("invalid-output");
    expect(actions(r.events, "plan.proposed")[0]?.detail["decidedBy"]).toBe("policy");
    expect(r.status).toBe("completed");
  });
});

describe("qualifying follows who actually decided", () => {
  const ANSWERS: Record<string, Record<string, unknown>> = {
    scout: H2_SINGLE,
    examiner: { summary: "charged twice", minimizeTo: [], suspectedCause: "no idempotency key", businessImpact: "double charge" },
    maintainer: {
      strategy: "provider-idempotency-key",
      rationale: "reuse one key per order",
      filesToTouch: ["src/worker.ts"],
      regressionTestIdea: "deliver twice",
      risks: [],
    },
  };

  /** Answers every role validly, except that the first `invalid` calls of `badRole` return garbage. */
  function scriptedRoles(calls: string[], badRole?: string, invalid = 0): ModelProvider {
    let left = invalid;
    return {
      id: "scripted-roles",
      supports: ["text"],
      async generate(request) {
        const role = request.agent?.id ?? "unknown";
        calls.push(role);
        if (role === badRole && left > 0) {
          left -= 1;
          return { content: "this is not json" };
        }
        return { content: JSON.stringify(ANSWERS[role]) };
      },
    };
  }

  const reportJson = (runDir: string): { qualifying: boolean } =>
    JSON.parse(readFileSync(join(runDir, "report.json"), "utf8")) as { qualifying: boolean };

  it.each(["scout", "examiner", "maintainer"])("disqualifies the run once when a %s decision falls back to policy", async (role) => {
    // Two invalid answers exhaust the guard's retry, so exactly one decision is made by the policy.
    const r = await run({ startQualifying: true, scripted: scriptedRoles([], role, 2) }, { maxCases: 2 });
    expect(actions(r.events, "run.started")[0]?.detail["qualifying"]).toBe(true);
    expect(r.status).toBe("completed");
    expect(r.store.runs.get()?.qualifying).toBe(false);
    expect(r.store.snapshot().run.qualifying).toBe(false);
    expect(reportJson(r.runDir).qualifying).toBe(false);
    const disqualified = actions(r.events, "run.disqualified");
    expect(disqualified).toHaveLength(1);
    expect(disqualified[0]).toMatchObject({
      status: "info",
      detail: { reason: "policy fallback", role, fallbackReason: "invalid-output" },
    });
  });

  it("emits run.disqualified only once when every later decision also falls back", async () => {
    const r = await run({ startQualifying: true, scripted: scriptedScout(H2_SINGLE) }, { maxCases: 3 });
    expect(r.store.runs.get()?.qualifying).toBe(false);
    expect(actions(r.events, "run.disqualified")).toHaveLength(1);
  });

  it("stays qualifying when the model made every decision", async () => {
    const calls: string[] = [];
    const r = await run({ startQualifying: true, scripted: scriptedRoles(calls) }, { maxCases: 2 });
    expect(r.status).toBe("completed");
    expect(new Set(calls)).toEqual(new Set(["scout", "examiner", "maintainer"]));
    expect(actions(r.events, "model.fallback")).toHaveLength(0);
    expect(r.store.runs.get()?.qualifying).toBe(true);
    expect(reportJson(r.runDir).qualifying).toBe(true);
    expect(actions(r.events, "run.disqualified")).toHaveLength(0);
  });

  it("keeps a disqualified run disqualified on resume", async () => {
    const h = makeHarness({ startQualifying: true, scripted: scriptedRoles([]) });
    const created = await createRun({ profile: "smoke", seed: 42, deps: h.deps, runsRoot: root, env: {}, limits: { maxCases: 1 } });
    created.coordinator.noteDecision("scout", "policy", "timeout");
    created.store.lease.release();
    created.store.close();
    const resumed = await resumeRun({ runId: created.runId, deps: h.deps, runsRoot: root, env: {} });
    expect(resumed.status).toBe("completed");
    expect(resumed.store.runs.get()?.qualifying).toBe(false);
    expect(reportJson(resumed.runDir).qualifying).toBe(false);
    expect(actions(resumed.store.events.after(0, 100_000), "run.disqualified")).toHaveLength(1);
  });
});

describe("run identity and the effect journal", () => {
  it("createRun returns the identity with manifest.json, lease and run.started before any work", async () => {
    const h = makeHarness();
    const created = await createRun({ profile: "smoke", seed: 7, deps: h.deps, runsRoot: root, env: {} });
    expect(created.runId).toMatch(/^run_/);
    expect(created.runDir).toBe(join(root, created.runId));
    const manifest = JSON.parse(readFileSync(join(created.runDir, "manifest.json"), "utf8")) as Record<string, unknown>;
    expect(manifest["lab"]).toBe("fixture");
    expect(manifest["seed"]).toBe(7);
    expect(manifest["sourceSha"]).toMatch(/^[0-9a-f]{40}$/);
    expect(created.store.lease.current()?.pid).toBe(process.pid);
    expect(created.store.runs.get()?.status).toBe("running");
    expect(created.store.events.after(0).map((e) => e.action)).toEqual(["run.started"]);
    expect(created.store.cases.list()).toHaveLength(0);
    created.store.close();
  });

  it("executes a repeated journaled operation once and reuses the stored result", async () => {
    const h = makeHarness();
    const { store, coordinator } = await createRun({ profile: "smoke", seed: 1, deps: h.deps, runsRoot: root, env: {} });
    const spec = { scenario: "s1", phase: "p", operation: "op", attempt: 1, intent: { x: 1 } };
    let executions = 0;
    const exec = async () => ({ value: ++executions });
    const never = async () => ({ kind: "retry" as const, reason: "not needed" });
    const first = await runJournaled(coordinator.jctx, spec, exec, never);
    const second = await runJournaled(coordinator.jctx, spec, exec, never);
    expect(executions).toBe(1);
    expect(second).toEqual(first);
    expect(store.counters.get()["reusedOperations"]).toBe(1);
    expect(store.events.after(0).some((e) => e.action === "op.reused")).toBe(true);
    expect(store.journal.get(journalKey(store, spec))?.status).toBe("completed");
    store.close();
  });

  it("re-executes an in-flight entry under the same key when reconcile says retry", async () => {
    const h = makeHarness();
    const { store, coordinator } = await createRun({ profile: "smoke", seed: 1, deps: h.deps, runsRoot: root, env: {} });
    const spec = { scenario: "s2", phase: "p", operation: "op", attempt: 1, intent: {} };
    const key = journalKey(store, spec);
    store.journal.begin(key, { phase: "p", operation: "op", intent: {} });
    let executions = 0;
    const out = await runJournaled(
      coordinator.jctx,
      spec,
      async (_ref, usedKey) => {
        expect(usedKey).toBe(key);
        return { value: ++executions };
      },
      async () => ({ kind: "retry", reason: "nothing durable" }),
    );
    expect(out).toEqual({ value: 1 });
    expect(store.journal.get(key)).toMatchObject({ status: "completed", beginCount: 2 });
    expect(store.events.after(0).some((e) => e.action === "op.retried")).toBe(true);
    store.close();
  });

  it("completes an in-flight entry from the outside world without executing again", async () => {
    const h = makeHarness();
    const { store, coordinator } = await createRun({ profile: "smoke", seed: 1, deps: h.deps, runsRoot: root, env: {} });
    const spec = { scenario: "s3", phase: "p", operation: "op", attempt: 1, intent: {} };
    store.journal.begin(journalKey(store, spec), { phase: "p", operation: "op", intent: {} });
    let executions = 0;
    const out = await runJournaled(
      coordinator.jctx,
      spec,
      async () => ({ value: ++executions }),
      async () => ({ kind: "completed", result: { value: 99 } }),
    );
    expect(out).toEqual({ value: 99 });
    expect(executions).toBe(0);
    expect(store.counters.get()["reusedOperations"]).toBe(1);
    store.close();
  });

  it("pauses an unreconcilable in-flight entry and refuses to run it again", async () => {
    const h = makeHarness();
    const { store, coordinator } = await createRun({ profile: "smoke", seed: 1, deps: h.deps, runsRoot: root, env: {} });
    const spec = { scenario: "s4", phase: "p", operation: "op", attempt: 1, intent: {} };
    const key = journalKey(store, spec);
    store.journal.begin(key, { phase: "p", operation: "op", intent: {} });
    let executions = 0;
    const exec = async () => ({ value: ++executions });
    const unreconcilable = async () => ({ kind: "unreconcilable" as const, reason: "cannot tell whether the PR exists" });
    await expect(runJournaled(coordinator.jctx, spec, exec, unreconcilable)).rejects.toBeInstanceOf(PausedOperationError);
    expect(store.journal.get(key)).toMatchObject({ status: "paused", pauseReason: "cannot tell whether the PR exists" });
    expect(store.events.after(0).some((e) => e.action === "op.paused")).toBe(true);
    await expect(runJournaled(coordinator.jctx, spec, exec, unreconcilable)).rejects.toBeInstanceOf(PausedOperationError);
    expect(executions).toBe(0);
    store.close();
  });
});
