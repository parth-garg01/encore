// TEST DATA: builds a synthetic finished run on disk through the real state store, so that tests can tamper with it.
// Nothing here comes from a real lab or model, and it must never be published as evidence.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SCHEMA_VERSION, canonicalJson, findingFingerprint, sha256 } from "@encore/contracts";
import type { Candidate, CaseRecord, Hook, Observation, OrderInput, RunRecord } from "@encore/contracts";
import { buildReport, writeReportAtomic } from "@encore/report";
import { openRunStore } from "@encore/state";
import type { EventInput, RunStore } from "@encore/state";

export const START = Date.parse("2026-12-01T18:00:00.000Z");
export const NOW = START + 24 * 3_600_000;
export const BASE_SHA = "a".repeat(40);
export const CANDIDATE_SHA = "c".repeat(40);
export const HOME = "/Users/janedoe";
const MINUTE = 60_000;
const DIGEST = `sha256:${"b".repeat(64)}`;

export interface SyntheticOptions {
  durationMin?: number;
  /** Batches between these minutes are not started; health ticks go on. */
  idle?: [number, number];
  /** No health ticks between these minutes. */
  silent?: [number, number];
  run?: Partial<RunRecord>;
  manifest?: Record<string, unknown>;
  decidedBy?: "model" | "policy";
  gate?: "passed" | "unavailable";
  /** Add `monotonicMs` to health ticks; the function can bend it. */
  monotonic?: (elapsedMs: number) => number;
  resumeAtMin?: number;
  patchExtra?: string;
  /** Candidate executions of the final attempt. Default: the failing recipe with a twin order. */
  replays?: { twin?: boolean; replay?: "pass" | "fail"; control?: "pass" | "fail"; dir?: string }[];
  replaySha?: "candidate" | "baseline";
  caseReason?: string;
}

const json = (v: unknown): string => `${JSON.stringify(v, null, 2)}\n`;

function put(path: string, text: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return sha256(text);
}

/** A run with one H1 defect and its repair at the start, then one new passing or duplicate case per batch. */
export function writeSyntheticRun(root: string, opts: SyntheticOptions = {}): string {
  const durationMin = opts.durationMin ?? 375;
  const by = opts.decidedBy ?? "model";
  const runId = "run_20261201T180000Z_abc123";
  const runDir = join(root, runId);
  let now = START;
  const store: RunStore = openRunStore(runDir, { clock: () => now });
  store.lease.acquire({ owner: "controller:1:test" });
  const iso = (t = now): string => new Date(t).toISOString();
  const limits: RunRecord["limits"] = {
    maxCases: 10_000,
    maxWaitingCases: 8,
    maxActiveLabs: 2,
    modelCallBudget: 400,
    modelCallTimeoutS: 120,
    maxRepairAttempts: 2,
    durationMs: durationMin * MINUTE,
  };
  const rec = store.runs.create({
    schemaVersion: SCHEMA_VERSION,
    runId,
    at: iso(),
    correlationId: runId,
    baseSha: BASE_SHA,
    manifestDigest: DIGEST,
    target: "checkout",
    profile: "overnight",
    seed: 42,
    startedAt: iso(),
    deadline: iso(START + durationMin * MINUTE),
    endedAt: null,
    modelProfile: "claude-code:test-model",
    qualifying: true,
    limits,
    status: "running",
    omegaRunIds: [],
    leaseGeneration: 0,
    ...opts.run,
  });
  put(
    join(runDir, "manifest.json"),
    json({
      runId,
      versions: { node: "v26.13.0", encore: "0.1.0" },
      sourceSha: BASE_SHA,
      manifestDigest: DIGEST,
      configDigest: sha256(canonicalJson({ limits: rec.limits, profile: rec.profile, seed: rec.seed })),
      startedAt: rec.startedAt,
      profile: rec.profile,
      seed: rec.seed,
      lab: "real",
      manifestPath: `${HOME}/encore/examples/checkout/encore.manifest.json`,
      model: rec.modelProfile,
      target: "checkout",
      ...opts.manifest,
    }),
  );
  const emit = (actor: EventInput["actor"], action: string, extra: Partial<EventInput> = {}): void =>
    void store.events.append({ actor, action, status: "info", correlationId: runId, ...extra });
  emit("controller", "run.started");

  let nextTick = START + MINUTE;
  let resumed = false;
  /** Move the clock, sending the health ticks that fall in between. */
  const to = (t: number): void => {
    while (nextTick <= t) {
      const minute = (nextTick - START) / MINUTE;
      now = nextTick;
      if (!resumed && opts.resumeAtMin !== undefined && minute >= opts.resumeAtMin) {
        resumed = true;
        emit("controller", "runner.crashed", { status: "crashed" });
        store.counters.incr("resumes");
        emit("controller", "runner.resumed", { status: "resumed" });
      }
      if (!opts.silent || minute <= opts.silent[0] || minute >= opts.silent[1])
        emit("health", "health.tick", { detail: opts.monotonic ? { monotonicMs: opts.monotonic(nextTick - START) } : {} });
      nextTick += MINUTE;
    }
    now = Math.max(now, t);
  };
  const step = (ms: number): void => to(now + ms);

  let serial = 0;
  const observe = (
    c: CaseRecord,
    dir: string,
    kind: Observation["kind"],
    attempt: number,
    verdict: "pass" | "fail",
    candidate: Candidate | null = null,
  ): void => {
    step(3000);
    const revision = candidate ? "candidate" : "baseline";
    const n = verdict === "pass" ? 1 : 2;
    const id = (prefix: string): string => `${prefix}_${String(++serial).padStart(12, "0")}`;
    const rows = c.inputs.flatMap((i) => {
      const chargeIds = Array.from({ length: n }, () => id("ch"));
      return [{ i, chargeIds, order: id("ord"), receipt: id("rcpt"), attempts: Array.from({ length: n }, () => id("att")) }];
    });
    const label = `${kind}-${attempt}`;
    const files: Record<string, string> = {
      "case.json": json({ ...c, revision }),
      [`exec/${label}/rows.json`]: json({
        charges: rows.flatMap((r) =>
          r.chargeIds.map((x) => ({
            id: x,
            orderRef: r.i.orderId,
            customerId: r.i.customerId,
            amountPaise: r.i.amountPaise,
            currency: "INR",
            status: "succeeded",
            idempotencyKey: null,
          })),
        ),
        orders: rows.map((r) => ({ id: r.order, orderId: r.i.orderId, amountPaise: r.i.amountPaise, currency: "INR", chargeId: r.chargeIds[0] })),
        receipts: rows.map((r) => ({ id: r.receipt, orderRef: r.i.orderId, recipient: r.i.recipient, chargeId: r.chargeIds[0] })),
        attempts: rows.flatMap((r) => r.attempts.map((x) => ({ id: x, orderId: r.i.orderId, workerPid: 4242 }))),
      }),
      [`exec/${label}/events.jsonl`]: `{"seq":1,"action":"case.started"}\n`,
      [`exec/${label}/dataset.json`]: json({
        seed: c.seed,
        inputs: c.inputs,
        sourceDir: candidate
          ? `${HOME}/encore/runs/${runId}/repairs/${candidate.candidateId}/${candidate.candidateId}-a1/examples/checkout`
          : `${HOME}/encore/examples/checkout`,
      }),
      [`logs/${label}-worker-1.log`]: `ready pid=4242 cwd=${HOME}/encore\n`,
    };
    const artifactHashes = Object.fromEntries(Object.entries(files).map(([rel, text]) => [rel, put(join(dir, rel), text)]));
    const hook = kind === "control" ? null : c.hook;
    const obs: Observation = {
      schemaVersion: SCHEMA_VERSION,
      runId,
      at: iso(),
      correlationId: c.caseId,
      caseId: c.caseId,
      attempt,
      kind,
      revision,
      sourceSha: opts.replaySha === "baseline" ? BASE_SHA : (candidate?.candidateSha ?? BASE_SHA),
      workerIdentity: "lab_test pids=4242",
      barrierEvents: hook === null ? [] : [{ hook, at: iso(now - 1000), workerPid: 4242, exitObserved: true }],
      hookReached: hook === null ? null : true,
      persistedRowIds: {
        charges: rows.flatMap((r) => r.chargeIds),
        orders: rows.map((r) => r.order),
        receipts: rows.map((r) => r.receipt),
        attempts: rows.flatMap((r) => r.attempts),
      },
      counts: rows.map((r) => ({ orderId: r.i.orderId, charges: n, successfulCharges: n, orders: 1, receipts: 1, attempts: n })),
      invariants: rows.map((r) => ({
        invariant: "one-charge-per-order",
        orderId: r.i.orderId,
        ok: n === 1,
        expected: "exactly 1 successful charge",
        observed: `${n} successful charges`,
      })),
      finalJobStates: rows.map((r) => ({ orderId: r.i.orderId, jobId: `msg_${r.i.orderId}`, state: "completed" })),
      elapsedMs: 2500,
      artifactHashes,
      verdict,
      verdictReason: verdict === "pass" ? "all invariant checks held" : "violated one-charge-per-order",
      serviceVersions: { postgres: "17.11", redis: "8.12.2" },
    };
    put(join(dir, `observation-${label}.json`), json(obs));
    const key = `op_${String(++serial).padStart(8, "0")}`;
    store.journal.begin(key, { phase: kind, operation: `lab.runCase.${kind}` });
    if (hook !== null) {
      emit("lab", "barrier.reached", { caseId: c.caseId, detail: { hook } });
      emit("lab", "worker.stopped", { caseId: c.caseId, detail: { hook, workerPid: 4242 } });
    }
    emit("lab", "lab.executed", { caseId: c.caseId, detail: { kind, attempt, revision, verdict } });
    store.journal.complete(key, obs);
    store.observations.put(obs, key);
  };

  const move = (c: CaseRecord, phase: CaseRecord["phase"]): void => {
    store.cases.transition(c.caseId, phase, `moved to ${phase}`);
    emit("controller", `case.${phase}`, { caseId: c.caseId });
  };

  let ordinal = 0;
  const runCase = (hook: Hook, verdict: "pass" | "fail"): { c: CaseRecord; findingId: string | null } => {
    const caseId = `case_test_${String(ordinal).padStart(4, "0")}`;
    const dir = join(runDir, "cases", caseId);
    step(2000);
    const inputs: OrderInput[] = [
      { orderId: "A", customerId: "cust_001", amountPaise: 50_000, currency: "INR", paymentToken: "tok_ok", recipient: "cust_001@example.test" },
    ];
    const c = store.cases.insert(
      {
        schemaVersion: SCHEMA_VERSION,
        runId,
        at: iso(),
        correlationId: caseId,
        caseId,
        target: "checkout",
        workflow: "checkout",
        phase: "planned",
        revision: "baseline",
        candidateId: null,
        seed: 42 + ordinal,
        hook,
        interruptions: 1,
        deliveryPattern: "single",
        providerDelayMs: 0,
        inputs,
        expectedInvariants: ["one-charge-per-order"],
        sourceSha: BASE_SHA,
        reason: opts.caseReason ?? `cover ${hook} with single delivery`,
        sourceRefs: ["src/worker.ts"],
        transitions: [],
        attempt: 1,
      },
      ordinal++,
    );
    store.counters.incr("modelCalls");
    put(join(dir, "plan.json"), json({ caseId, scenarioId: `checkout:${hook.toLowerCase()}:single`, reason: c.reason, decidedBy: by }));
    emit("scout", "plan.proposed", { status: "ok", caseId, detail: { decidedBy: by, fallbackReason: null } });
    move(c, "control");
    observe(c, dir, "control", 1, "pass");
    emit("examiner", "control.passed", { status: "ok", caseId });
    move(c, "exercising");
    observe(c, dir, "exercise", 1, verdict);
    move(c, "checking");
    if (verdict === "fail") for (const attempt of [2, 3]) observe(c, dir, "exercise", attempt, "fail");
    move(c, verdict === "fail" ? "reproduced" : "passed");
    const logs = ["control-1", "exercise-1", ...(verdict === "fail" ? ["exercise-2", "exercise-3"] : [])];
    const evidencePath = `cases/${caseId}/evidence.json`;
    let findingId: string | null = null;
    if (verdict === "fail") {
      const { finding, created } = store.findings.upsertByFingerprint({
        schemaVersion: SCHEMA_VERSION,
        runId,
        at: iso(),
        correlationId: caseId,
        findingId: `fnd_test_${String(ordinal).padStart(4, "0")}`,
        fingerprint: findingFingerprint({ target: "checkout", hook, invariants: ["one-charge-per-order"], deliveryPattern: "single" }),
        caseId,
        controlResult: "pass",
        violatedInvariants: ["one-charge-per-order"],
        hook,
        reproductions: 3,
        reproductionCaseIds: [caseId],
        evidencePaths: [evidencePath],
        replayCommand: `node apps/runner/src/cli.ts replay --run ${runId} --case ${caseId} --revision baseline`,
        summary: "The order was charged twice.",
        businessImpact: "Customers can be charged twice.",
        status: "open",
      });
      findingId = finding.findingId;
      emit("examiner", created ? "finding.opened" : "finding.duplicate", { caseId, findingId });
    }
    const count = (charges: number) => [{ orderId: "A", charges, orders: 1, receipts: 1 }];
    put(
      join(runDir, evidencePath),
      json({
        schemaVersion: SCHEMA_VERSION,
        runId,
        at: iso(),
        correlationId: caseId,
        caseId,
        findingId,
        verdict: verdict === "fail" ? "reproduced" : "pass",
        verdictReason: "recorded by the test",
        controlVerdict: "pass",
        reproductions: verdict === "fail" ? 3 : 0,
        observed: count(verdict === "fail" ? 2 : 1),
        expected: count(1),
        violated: verdict === "fail" ? ["one-charge-per-order"] : [],
        replayRecipe: `node apps/runner/src/cli.ts replay --run ${runId} --case ${caseId} --revision baseline`,
        logPaths: logs.map((l) => `cases/${caseId}/observation-${l}.json`),
        analysis: null,
        decidedBy: by,
      }),
    );
    return { c, findingId };
  };

  const repair = (c: CaseRecord, findingId: string): void => {
    const candidateId = "cand_test_0001";
    const dir = join(runDir, "repairs", candidateId);
    const patch = `diff --git a/examples/checkout/src/payments.ts b/examples/checkout/src/payments.ts\n--- a/examples/checkout/src/payments.ts\n+++ b/examples/checkout/src/payments.ts\n@@ -1 +1 @@\n-charge(order)\n+charge(order, { key: order.orderId })\n${opts.patchExtra ?? ""}`;
    store.candidates.put({
      schemaVersion: SCHEMA_VERSION,
      runId,
      at: iso(),
      correlationId: findingId,
      candidateId,
      findingId,
      attempt: 1,
      state: "proposed",
      transitions: [],
      parentSha: BASE_SHA,
      candidateSha: null,
      branch: null,
      patchHash: null,
      patchPath: null,
      changedFiles: [],
      linesChanged: 0,
      editor: { tool: "tirion", sessionId: null, exitCode: null, outcome: null, durationMs: null, summary: null },
      policyViolations: [],
      regressionTest: { path: null, failsOnBaseline: null, passesOnCandidate: null },
      verification: [],
      gate: null,
      gateHistory: [],
      prUrl: null,
      limitations: [],
      recommendedAction: null,
    });
    store.counters.incr("modelCalls");
    store.candidates.transition(candidateId, "editing", "repair requested", 1);
    emit("maintainer", "repair.proposed", { status: "started", findingId, candidateId, detail: { decidedBy: by, fallbackReason: null } });
    step(5 * MINUTE);
    const edited = store.candidates.put({
      ...(store.candidates.get(candidateId) as Candidate),
      candidateSha: CANDIDATE_SHA,
      branch: `encore/repair/${findingId}/a1`,
      patchHash: put(join(dir, "patch.diff"), patch),
      patchPath: `repairs/${candidateId}/patch.diff`,
      changedFiles: ["examples/checkout/src/payments.ts"],
      linesChanged: 2,
      editor: { tool: "tirion", sessionId: "sess_private", exitCode: 0, outcome: "success", durationMs: 42_000, summary: `Edited ${HOME}/encore.` },
      regressionTest: { path: "test/regression/once.test.ts", failsOnBaseline: true, passesOnCandidate: true },
    });
    put(join(dir, "tirion-result.json"), json({ bin: `${HOME}/.local/bin/tirion`, raw: { session_id: "sess_private" } }));
    emit("maintainer", "repair.completed", { status: "ok", findingId, candidateId });
    store.candidates.transition(candidateId, "replaying", "replaying the recipe", 1);
    for (const r of opts.replays ?? [{}]) {
      const inputs = r.twin === false ? c.inputs : c.inputs.flatMap((i) => [i, { ...i, orderId: `${i.orderId}2` }]);
      const target = join(dir, "replay", "1", r.dir ?? "");
      observe({ ...c, inputs }, target, "replay", 1, r.replay ?? "pass", edited);
      observe({ ...c, inputs }, target, "control", 1, r.control ?? "pass", edited);
    }
    store.candidates.put({ ...(store.candidates.get(candidateId) as Candidate), verification: [{ caseId: c.caseId, verdict: "pass" }] });
    emit("maintainer", "replay.finished", { status: "ok", findingId, candidateId, caseId: c.caseId });
    store.candidates.transition(candidateId, "quality_pending", "replay passed", 1);
    const passed = opts.gate !== "unavailable";
    const gate: NonNullable<Candidate["gate"]> = {
      status: passed ? "passed" : "unavailable",
      revision: passed ? CANDIDATE_SHA : null,
      projectKey: passed ? "encore" : null,
      branch: null,
      pullRequest: null,
      analysisId: passed ? "AX-1" : null,
      url: passed ? "https://sonarcloud.io/dashboard?id=encore" : null,
      conditions: [],
      issues: [],
      checkedAt: iso(),
      detail: "checked by the test",
    };
    store.candidates.put({ ...(store.candidates.get(candidateId) as Candidate), gate, gateHistory: [gate] });
    emit("sonar", "gate.checked", { findingId, candidateId });
    if (passed) store.candidates.transition(candidateId, "ready_for_review", "quality gate passed", 1);
    store.findings.update(findingId, { status: passed ? "repaired" : "repair-proposed" });
  };

  const first = runCase("H1", "fail");
  repair(first.c, first.findingId as string);
  for (let m = 10; m < durationMin; m += 10) {
    if (opts.idle && m >= opts.idle[0] && m < opts.idle[1]) continue;
    to(START + m * MINUTE);
    runCase(m % 20 === 0 ? "H1" : "H0", m % 20 === 0 ? "fail" : "pass");
  }
  to(START + durationMin * MINUTE);
  store.checkpoints.save({ workflowKey: "scout:test", workflowFingerprint: "f", step: "scout:test#1:done", checkpoint: { messages: ["raw model text"] } });
  emit("controller", "checkpoint.saved", { status: "ok", detail: { generation: 1 } });
  store.runs.update({ status: "completed", endedAt: iso() });
  emit("controller", "run.completed", { status: "ok" });
  writeReportAtomic(runDir, buildReport(store.snapshot()), ["json", "md", "html"]);
  emit("report", "report.written", { status: "ok" });
  store.lease.release();
  store.close();
  return runDir;
}

/** Change the database behind the store's back, as a forger would. */
export function editDb(runDir: string, edit: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(join(runDir, "state.sqlite"));
  try {
    db.exec("BEGIN");
    edit(db);
    db.exec("COMMIT");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
}

/** Edit every JSON row of a table; the callback changes the record in place or returns false to delete the row. */
export function editRows(runDir: string, table: string, edit: (record: Record<string, unknown>) => void | false): void {
  editDb(runDir, (db) => {
    for (const row of db.prepare(`SELECT rowid AS id, json FROM ${table}`).all() as { id: number; json: string }[]) {
      const record = JSON.parse(row.json) as Record<string, unknown>;
      if (edit(record) === false) db.prepare(`DELETE FROM ${table} WHERE rowid=?`).run(row.id);
      else db.prepare(`UPDATE ${table} SET json=? WHERE rowid=?`).run(JSON.stringify(record), row.id);
    }
  });
}

/** Bring events.jsonl and the reports in line with a changed database, so that only deeper checks can notice. */
export function coverTracks(runDir: string): void {
  const store = openRunStore(runDir, { readOnly: true });
  try {
    const snapshot = store.snapshot();
    writeFileSync(join(runDir, "events.jsonl"), snapshot.events.map((e) => `${JSON.stringify(e)}\n`).join(""));
    writeReportAtomic(runDir, buildReport(snapshot), ["json", "md", "html"]);
  } finally {
    store.close();
  }
}

export function editText(path: string, edit: (text: string) => string): void {
  const before = readFileSync(path, "utf8");
  const after = edit(before);
  if (after === before) throw new Error(`the edit did not change ${path}`);
  writeFileSync(path, after);
}
