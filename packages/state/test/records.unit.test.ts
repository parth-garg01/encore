import { afterEach, describe, expect, it } from "vitest";
import { TransitionError } from "@encore/contracts";
import { ReadOnlyStoreError } from "../src/index.ts";
import { caseId, makeCandidate, makeCase, makeFinding, makeObservation, makeRun, RUN_ID, Sandbox } from "./fixtures.ts";

const sb = new Sandbox();
afterEach(() => sb.cleanup());

describe("runs", () => {
  it("round-trips create/get/update and rejects invalid records", () => {
    const store = sb.openLeased(sb.dir());
    expect(store.runs.get()).toBeNull();
    const created = store.runs.create(makeRun());
    expect(created.leaseGeneration).toBe(store.generation);
    expect(store.runs.get()).toEqual(created);

    expect(() => store.runs.create(makeRun())).toThrow(/already exists/);
    expect(() => store.runs.create(makeRun({ baseSha: "abc" }))).toThrow(/40-character/);

    const updated = store.runs.update({ status: "running", omegaRunIds: ["omega-1"], leaseGeneration: 99 });
    expect(updated.status).toBe("running");
    expect(updated.omegaRunIds).toEqual(["omega-1"]);
    expect(updated.leaseGeneration).toBe(store.generation);
    expect(() => store.runs.update({ profile: "bogus" as never })).toThrow();
    expect(() => store.runs.update({ runId: "run_other0000" })).toThrow(/run id/);
    expect(store.runs.get()?.status).toBe("running");
  });
});

describe("cases", () => {
  it("insert is idempotent and rejects different content for the same ID", () => {
    const store = sb.openLeased(sb.dir());
    store.runs.create(makeRun());
    store.cases.insert(makeCase(1), 1);
    store.cases.insert(makeCase(1), 1);
    expect(store.cases.list()).toHaveLength(1);
    expect(() => store.cases.insert(makeCase(1, { reason: "something else" }), 1)).toThrow(/different content/);
    store.cases.insert(makeCase(2), 2);
    store.cases.insert(makeCase(3), 0);
    expect(store.cases.list().map((c) => c.caseId)).toEqual([caseId(3), caseId(1), caseId(2)]);
    expect(store.cases.get(caseId(2))?.seed).toBe(2);
    expect(store.cases.get("case_missing000")).toBeNull();
  });

  it("records legal transitions with reason and attempt, rejects illegal ones, ignores repeats", () => {
    const store = sb.openLeased(sb.dir());
    store.runs.create(makeRun());
    store.cases.insert(makeCase(1), 1);

    const c1 = store.cases.transition(caseId(1), "control", "control run started");
    expect(c1.phase).toBe("control");
    expect(c1.transitions).toHaveLength(1);
    expect(c1.transitions[0]).toMatchObject({ from: "planned", to: "control", reason: "control run started", attempt: 1 });

    const c2 = store.cases.transition(caseId(1), "exercising", "fault armed", 2);
    expect(c2.transitions[1]).toMatchObject({ from: "control", to: "exercising", attempt: 2 });

    expect(() => store.cases.transition(caseId(1), "passed", "skip ahead")).toThrow(TransitionError);
    expect(store.cases.get(caseId(1))?.phase).toBe("exercising");

    const again = store.cases.transition(caseId(1), "exercising", "redelivered");
    expect(again.transitions).toHaveLength(2);
    expect(store.cases.get(caseId(1))?.transitions).toHaveLength(2);
    expect(() => store.cases.transition("case_missing000", "control", "x")).toThrow(/unknown case/);
  });
});

describe("observations", () => {
  it("put twice with the same opKey keeps one row", () => {
    const store = sb.openLeased(sb.dir());
    store.runs.create(makeRun());
    const first = store.observations.put(makeObservation(1), "op-1");
    const second = store.observations.put(makeObservation(1, { verdictReason: "different" }), "op-1");
    expect(second).toEqual(first);
    expect(store.observations.list()).toHaveLength(1);
    store.observations.put(makeObservation(2), "op-2");
    expect(store.observations.list()).toHaveLength(2);
    expect(store.observations.list(caseId(2))).toHaveLength(1);
  });
});

describe("findings", () => {
  it("deduplicates by fingerprint and merges reproductions", () => {
    const store = sb.openLeased(sb.dir());
    store.runs.create(makeRun());
    const a = store.findings.upsertByFingerprint(makeFinding());
    expect(a.created).toBe(true);
    const b = store.findings.upsertByFingerprint(
      makeFinding({
        findingId: "fnd_000002abcd",
        reproductions: 2,
        reproductionCaseIds: [caseId(1), caseId(2)],
        status: "repair-proposed",
      }),
    );
    expect(b.created).toBe(false);
    expect(b.finding.findingId).toBe("fnd_000001abcd");
    expect(b.finding.reproductionCaseIds).toEqual([caseId(1), caseId(2)]);
    expect(b.finding.reproductions).toBe(2);
    expect(b.finding.status).toBe("open");
    expect(store.findings.list()).toHaveLength(1);
    expect(store.findings.get("fnd_000002abcd")).toBeNull();

    const updated = store.findings.update("fnd_000001abcd", { status: "repaired" });
    expect(updated.status).toBe("repaired");
    expect(store.findings.get("fnd_000001abcd")?.status).toBe("repaired");
  });
});

describe("candidates", () => {
  it("follows repair transitions with one bounded second attempt", () => {
    const store = sb.openLeased(sb.dir());
    store.runs.create(makeRun());
    store.candidates.put(makeCandidate());
    const id = "cand_000001abcd";

    expect(() => store.candidates.transition(id, "replaying", "skip", 1)).toThrow(TransitionError);
    expect(store.candidates.transition(id, "editing", "repair started", 1).attempt).toBe(1);
    store.candidates.transition(id, "replaying", "replay started", 1);
    const second = store.candidates.transition(id, "editing", "replay failed; second attempt", 1);
    expect(second.attempt).toBe(2);
    expect(second.transitions.at(-1)).toMatchObject({ from: "replaying", to: "editing", attempt: 2 });
    store.candidates.transition(id, "replaying", "replay started", 2);
    expect(() => store.candidates.transition(id, "editing", "third attempt", 2)).toThrow(/attempt budget/);
    expect(store.candidates.get(id)?.state).toBe("replaying");
    expect(store.candidates.transition(id, "needs_human", "budget exhausted", 2).state).toBe("needs_human");
    // repeated delivery of the terminal transition is a no-op
    expect(store.candidates.transition(id, "needs_human", "again", 2).transitions).toHaveLength(5);

    expect(store.candidates.list("fnd_000001abcd")).toHaveLength(1);
    expect(store.candidates.list("fnd_other00000")).toHaveLength(0);
  });
});

describe("capabilities and counters", () => {
  it("stores capabilities by name", () => {
    const store = sb.openLeased(sb.dir());
    store.capabilities.set({ name: "model", status: "ready", detail: "ok", fix: null });
    store.capabilities.set({ name: "model", status: "degraded", detail: "slow", fix: "retry" });
    expect(store.capabilities.list()).toEqual([{ name: "model", status: "degraded", detail: "slow", fix: "retry" }]);
    expect(() => store.capabilities.set({ name: "x", status: "weird" as never, detail: "", fix: null })).toThrow();
  });

  it("tryConsume respects the limit and survives reopening", () => {
    const dir = sb.dir();
    const first = sb.openLeased(dir);
    expect(first.counters.tryConsume("modelCalls", 2)).toBe(true);
    expect(first.counters.tryConsume("modelCalls", 2)).toBe(true);
    expect(first.counters.tryConsume("modelCalls", 2)).toBe(false);
    expect(first.counters.incr("resumes")).toBe(1);
    expect(first.counters.incr("resumes", 2)).toBe(3);
    first.close();

    const second = sb.openLeased(dir);
    expect(second.counters.get()).toEqual({ modelCalls: 2, resumes: 3 });
    expect(second.counters.tryConsume("modelCalls", 2)).toBe(false);
    expect(second.counters.tryConsume("modelCalls", 3)).toBe(true);
    expect(second.counters.get()["modelCalls"]).toBe(3);
  });
});

describe("snapshot", () => {
  it("returns parts that parse with the contract schemas", async () => {
    const { CaseRecord, Candidate, Capability, EventRecord, Finding, Observation, RunRecord, parseRecord } =
      await import("@encore/contracts");
    const dir = sb.dir();
    const store = sb.openLeased(dir);
    store.runs.create(makeRun());
    store.cases.insert(makeCase(1), 1);
    store.observations.put(makeObservation(1), "op-1");
    store.findings.upsertByFingerprint(makeFinding());
    store.candidates.put(makeCandidate());
    store.capabilities.set({ name: "model", status: "ready", detail: "ok", fix: null });
    store.events.append({ actor: "controller", action: "run.started", status: "started", correlationId: "c1" });
    store.counters.incr("modelCalls");
    store.checkpoints.save({ workflowKey: "wf", workflowFingerprint: "fp", step: "plan", checkpoint: { a: 1 } });

    const snap = store.snapshot();
    expect(parseRecord(RunRecord, snap.run).runId).toBe(RUN_ID);
    for (const c of snap.cases) parseRecord(CaseRecord, c);
    for (const o of snap.observations) parseRecord(Observation, o);
    for (const f of snap.findings) parseRecord(Finding, f);
    for (const c of snap.candidates) parseRecord(Candidate, c);
    for (const e of snap.events) parseRecord(EventRecord, e);
    for (const c of snap.capabilities) Capability.parse(c);
    expect([snap.cases.length, snap.observations.length, snap.findings.length, snap.candidates.length, snap.events.length]).toEqual([
      1, 1, 1, 1, 1,
    ]);
    expect(snap.checkpoints).toHaveLength(1);
    expect(Object.keys(snap.checkpoints[0] ?? {}).sort()).toEqual(["at", "digest", "generation", "step"]);
    expect(snap.counters).toEqual({ modelCalls: 1, resumes: 0, reusedOperations: 0 });
    expect(snap.runDir).toBe((await import("node:fs")).realpathSync(dir));
  });

  it("requires a run record", () => {
    const store = sb.openLeased(sb.dir());
    expect(() => store.snapshot()).toThrow(/no run record/);
  });
});

describe("workflows", () => {
  it("registers workflow runs idempotently and tracks Omega run IDs", () => {
    const store = sb.openLeased(sb.dir());
    store.runs.create(makeRun());
    const a = store.workflows.start("wf-1", "case", { caseId: caseId(1) });
    expect(a).toMatchObject({ status: "running", attempts: 1, input: { caseId: caseId(1) }, output: null });
    expect(store.workflows.start("wf-1", "case", { caseId: caseId(1) }).attempts).toBe(2);

    store.workflows.setOmegaRunId("wf-1", "omega-1");
    store.workflows.setOmegaRunId("wf-1", "omega-1");
    expect(store.runs.get()?.omegaRunIds).toEqual(["omega-1"]);
    expect(store.workflows.get("wf-1")?.omegaRunId).toBe("omega-1");

    store.workflows.finish("wf-1", "succeeded", { ok: true });
    expect(store.workflows.start("wf-1", "case", {}).attempts).toBe(2);
    expect(store.workflows.get("wf-1")).toMatchObject({ status: "succeeded", output: { ok: true } });
    store.workflows.start("wf-2", "case", {});
    expect(store.workflows.list({ status: "running" }).map((w) => w.workflowKey)).toEqual(["wf-2"]);
    expect(store.workflows.list()).toHaveLength(2);
    expect(() => store.workflows.finish("nope", "failed", null)).toThrow(/unknown workflow/);
  });
});

describe("read-only store", () => {
  it("serves reads and rejects every mutation", () => {
    const dir = sb.dir();
    const writer = sb.openLeased(dir);
    writer.runs.create(makeRun());
    writer.cases.insert(makeCase(1), 1);
    writer.journal.begin("op_1", { phase: "p", operation: "o" });

    const ro = sb.open(dir, { readOnly: true });
    expect(ro.runs.get()?.runId).toBe(RUN_ID);
    expect(ro.cases.list()).toHaveLength(1);
    expect(ro.snapshot().cases).toHaveLength(1);

    const mutations: Array<() => unknown> = [
      () => ro.runs.update({ status: "running" }),
      () => ro.runs.create(makeRun()),
      () => ro.cases.transition(caseId(1), "control", "x"),
      () => ro.cases.insert(makeCase(2), 2),
      () => ro.observations.put(makeObservation(1), "k"),
      () => ro.findings.upsertByFingerprint(makeFinding()),
      () => ro.candidates.put(makeCandidate()),
      () => ro.capabilities.set({ name: "a", status: "ready", detail: "", fix: null }),
      () => ro.counters.incr("modelCalls"),
      () => ro.counters.tryConsume("modelCalls", 5),
      () => ro.events.append({ actor: "controller", action: "x.y", status: "info", correlationId: "c" }),
      () => ro.events.syncJsonl(),
      () => ro.journal.begin("op_2", { phase: "p", operation: "o" }),
      () => ro.workflows.start("w", "k", {}),
      () => ro.checkpoints.save({ workflowKey: "w", workflowFingerprint: "f", step: "s", checkpoint: {} }),
      () => ro.lease.acquire({ owner: "ro" }),
    ];
    for (const m of mutations) expect(m).toThrow(ReadOnlyStoreError);
    expect(writer.cases.get(caseId(1))?.phase).toBe("planned");
    expect(writer.journal.get("op_2")).toBeNull();
  });
});
