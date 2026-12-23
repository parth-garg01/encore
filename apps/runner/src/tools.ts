import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  Candidate,
  EvidenceBundle,
  ExperimentPlan,
  GateEvidence,
  SCHEMA_VERSION,
  TERMINAL_CASE_STATES,
  compareCodeUnits,
  finalReplayPassed,
  findingFingerprint,
  newId,
  parseRecord,
} from "@encore/contracts";
import type { CaseRecord, Finding, Invariant, Observation, OrderInput, RepairRequest, RepairResult } from "@encore/contracts";
import { buildRolePrompt, parseEnvelope, policyScout } from "@encore/agents";
import type { ScoutContext } from "@encore/agents";
import { followUpPrompt, gateFeedback } from "@encore/repair";
import type { Published } from "@encore/repair";
import { writeFileAtomic } from "@encore/state";
import { tool } from "@future-agi/omega-core";
import type { JsonObject, ToolDefinition } from "@future-agi/omega-core";
import type { Coordinator } from "./coordinator.ts";
import { candidateSourceDir, pathPolicyViolations, repairWorktreePath, sourcePrefixOf } from "./deps.ts";
import { journalKey, runJournaled } from "./journaled.ts";
import { ordersFor, withTwinOrder } from "./seed.ts";

type PropType = "string" | "number";
type ToolMap = Record<string, ToolDefinition>;

function argStr(a: JsonObject, name: string): string {
  const v = a[name];
  if (typeof v !== "string" || v === "") throw new Error(`tool argument ${name} must be a non-empty string`);
  return v;
}

function argNum(a: JsonObject, name: string): number {
  const v = a[name];
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`tool argument ${name} must be a number`);
  return v;
}

const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`);

function violatedOf(o: Observation): Invariant[] {
  return [...new Set(o.invariants.filter((i) => !i.ok).map((i) => i.invariant))].sort(compareCodeUnits);
}

function orderCountOf(c: CaseRecord): number {
  return c.inputs.filter((o) => o.paymentToken === "tok_ok" && o.orderId !== "B").length;
}

function isTerminal(phase: string): boolean {
  return (TERMINAL_CASE_STATES as readonly string[]).includes(phase);
}

/** How many reproduction cases of other findings each repair attempt replays. */
const MAX_EARLIER_CASES = 2;

const VERDICT_RANK: Record<Observation["verdict"], number> = { pass: 0, inconclusive: 1, blocked: 2, fail: 3 };

/** The recipe of `base` with orders it was not found with: a new seed, a twin order, and order IDs of its own. */
function newOrdersFor(base: CaseRecord, seed: number): OrderInput[] {
  const orders = ordersFor(
    {
      hook: base.hook,
      deliveryPattern: base.deliveryPattern,
      interruptions: base.interruptions,
      providerDelayMs: base.providerDelayMs,
      orderCount: Math.max(1, orderCountOf(base)),
      includeTwinOrder: true,
      includeDeclined: base.inputs.some((o) => o.paymentToken === "tok_decline"),
      reason: base.reason,
      sourceRefs: base.sourceRefs,
    },
    seed,
  );
  return orders.map((o) => ({ ...o, orderId: `${o.orderId}-s${seed}` }));
}

const SCOUT_PROPS: Record<string, PropType> = { caseId: "string", ordinal: "number", seed: "number" };
const CASE_PROPS: Record<string, PropType> = { caseId: "string" };
const REPAIR_PROPS: Record<string, PropType> = { candidateId: "string", findingId: "string", attempt: "number" };

/** The Omega tools behind every workflow step. Each one is state-driven and idempotent: Omega re-runs the in-flight tool step on resume. */
export function createTools(c: Coordinator): ToolMap {
  const defs: ToolMap = {};

  const add = (
    name: string,
    unitOf: (a: JsonObject) => string,
    props: Record<string, PropType>,
    run: (a: JsonObject) => Promise<string> | string,
  ): void => {
    defs[name] = tool({
      name,
      description: `Encore workflow step ${name}. Internal: arguments come from the workflow, never from a model.`,
      inputSchema: {
        type: "object",
        properties: Object.fromEntries(Object.entries(props).map(([k, t]) => [k, { type: t }])),
        required: Object.keys(props),
        additionalProperties: false,
      } as JsonObject,
      execute: async (input: JsonObject) => {
        const unitKey = unitOf(input);
        try {
          await c.deps.toolHook?.(name, { unitKey });
          return await run(input);
        } catch (err) {
          c.noteToolError(unitKey, err);
          throw err;
        }
      },
    });
  };

  const scoutKey = (a: JsonObject): string => `scout:${argStr(a, "caseId")}`;
  const examineKey = (a: JsonObject): string => `examine:${argStr(a, "caseId")}`;
  const analyzeKey = (a: JsonObject): string => `analyze:${argStr(a, "caseId")}`;
  const repairKey = (a: JsonObject): string => `repair:${argStr(a, "candidateId")}:${argNum(a, "attempt")}`;

  const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
  const evidencePath = (caseId: string): string => join(c.caseDir(caseId), "evidence.json");
  const readEvidence = (caseId: string): EvidenceBundle => parseRecord(EvidenceBundle, readJson(evidencePath(caseId)));
  const needCase = (caseId: string): CaseRecord => {
    const rec = c.store.cases.get(caseId);
    if (!rec) throw new Error(`unknown case ${caseId}`);
    return rec;
  };
  const findObs = (
    caseId: string,
    kind: Observation["kind"],
    attempt: number,
    revision: Observation["revision"] = "baseline",
  ): Observation | undefined =>
    c.store.observations.list(caseId).find((o) => o.kind === kind && o.attempt === attempt && o.revision === revision);

  // ---------------------------------------------------------------------------------------------
  // Scout
  // ---------------------------------------------------------------------------------------------

  const scoutContext = (caseId: string, ordinal: number, seed: number): ScoutContext => ({
    ordinal,
    seed,
    hooks: c.resolved.manifest.hooks,
    coverage: c.store.cases
      .list()
      .filter((x) => x.caseId !== caseId)
      .map((x) => ({
        hook: x.hook,
        deliveryPattern: x.deliveryPattern,
        orderCount: orderCountOf(x),
        providerDelayMs: x.providerDelayMs,
        interruptions: x.interruptions,
        verdict: x.phase,
      })),
    sourceRefs: c.sourceRefs(),
  });

  add("read_source", scoutKey, SCOUT_PROPS, (a) =>
    buildRolePrompt("scout", scoutContext(argStr(a, "caseId"), argNum(a, "ordinal"), argNum(a, "seed"))),
  );

  add("persist_plan", scoutKey, { ...SCOUT_PROPS, envelope: "string" }, (a) => {
    const caseId = argStr(a, "caseId");
    if (c.store.cases.get(caseId)) return `exists:${caseId}`;
    const ordinal = argNum(a, "ordinal");
    const seed = argNum(a, "seed");
    let { decision, decidedBy, fallbackReason } = parseEnvelope("scout", argStr(a, "envelope"));
    const manifest = c.resolved.manifest;
    if (decision.hook !== null && !manifest.hooks.includes(decision.hook)) {
      // The model proposed a hook this target does not declare: deterministic code decides instead.
      decision = policyScout(scoutContext(caseId, ordinal, seed));
      decidedBy = "policy";
      fallbackReason = "hook-not-in-manifest";
    }
    c.noteDecision("scout", decidedBy, fallbackReason);
    const run = c.run();
    const at = c.now();
    const inputs = ordersFor(decision, seed);
    const rec: CaseRecord = {
      schemaVersion: SCHEMA_VERSION,
      runId: run.runId,
      at,
      correlationId: caseId,
      caseId,
      target: run.target,
      workflow: "checkout",
      phase: "planned",
      revision: "baseline",
      candidateId: null,
      seed,
      hook: decision.hook,
      interruptions: decision.interruptions,
      deliveryPattern: decision.deliveryPattern,
      providerDelayMs: decision.providerDelayMs,
      inputs,
      expectedInvariants: manifest.invariants,
      sourceSha: run.baseSha,
      reason: decision.reason,
      sourceRefs: decision.sourceRefs,
      transitions: [],
      attempt: 1,
    };
    c.store.cases.insert(rec, ordinal);
    const plan = parseRecord(ExperimentPlan, {
      schemaVersion: SCHEMA_VERSION,
      runId: run.runId,
      at,
      correlationId: caseId,
      caseId,
      scenarioId: `checkout:${decision.hook?.toLowerCase() ?? "nohook"}:${decision.deliveryPattern}`,
      reason: decision.reason,
      sourceRefs: decision.sourceRefs,
      seed,
      hook: decision.hook,
      interruptions: decision.interruptions,
      deliveryPattern: decision.deliveryPattern,
      providerDelayMs: decision.providerDelayMs,
      inputs,
      invariants: manifest.invariants,
      budget: { maxWallMs: manifest.limits.caseTimeoutMs, maxModelCalls: 1 },
      decidedBy,
      revision: "baseline",
      candidateId: null,
    });
    mkdirSync(c.caseDir(caseId), { recursive: true });
    writeFileAtomic(join(c.caseDir(caseId), "plan.json"), `${JSON.stringify(plan, null, 2)}\n`);
    c.emit({
      actor: "scout",
      action: "plan.proposed",
      status: "ok",
      caseId,
      correlationId: caseId,
      detail: {
        hook: decision.hook,
        deliveryPattern: decision.deliveryPattern,
        reason: decision.reason,
        decidedBy,
        fallbackReason,
        seed,
        ordinal,
      },
    });
    return `planned:${caseId}`;
  });

  // ---------------------------------------------------------------------------------------------
  // Examine
  // ---------------------------------------------------------------------------------------------

  add("run_control", examineKey, CASE_PROPS, async (a) => {
    const caseId = argStr(a, "caseId");
    const rec = needCase(caseId);
    if (rec.phase === "planned") c.moveCase(caseId, "control", "running the no-fault control on a clean dataset");
    else if (rec.phase !== "control") return `skipped:${rec.phase}`;
    const obs = await c.labOp({
      c: rec,
      kind: "control",
      attempt: 1,
      revision: "baseline",
      sourceDir: c.resolved.sourceDir,
      artifactDir: c.caseDir(caseId),
      scenario: caseId,
      phase: "control",
    });
    if (obs.verdict === "pass") {
      c.emit({
        actor: "examiner",
        action: "control.passed",
        status: "ok",
        caseId,
        correlationId: caseId,
        detail: { reason: obs.verdictReason },
      });
      return "pass";
    }
    c.emit({
      actor: "examiner",
      action: "control.failed",
      status: "failed",
      caseId,
      correlationId: caseId,
      detail: { verdict: obs.verdict, reason: obs.verdictReason },
    });
    if (obs.verdict === "inconclusive") c.moveCase(caseId, "inconclusive", `control inconclusive: ${obs.verdictReason}`);
    else c.moveCase(caseId, "blocked", `no-fault control failed: ${obs.verdictReason}`);
    return obs.verdict;
  });

  add("run_exercise", examineKey, CASE_PROPS, async (a) => {
    const caseId = argStr(a, "caseId");
    const rec = needCase(caseId);
    if (rec.phase === "control")
      c.moveCase(caseId, "exercising", `control passed; exercising hook ${rec.hook ?? "none"} with ${rec.deliveryPattern} delivery`);
    else if (rec.phase !== "exercising") return `skipped:${rec.phase}`;
    const obs = await c.labOp({
      c: rec,
      kind: "exercise",
      attempt: 1,
      revision: "baseline",
      sourceDir: c.resolved.sourceDir,
      artifactDir: c.caseDir(caseId),
      scenario: caseId,
      phase: "exercising",
      beforeRun: () => {
        const list = c.store.cases.list();
        const index = list.findIndex((x) => x.caseId === caseId);
        const first = list[0];
        if (index >= 1 && first && isTerminal(first.phase)) c.barrier("case-active", { caseId, completedCase: first.caseId });
      },
    });
    if (obs.verdict === "blocked") c.moveCase(caseId, "blocked", `lab blocked: ${obs.verdictReason}`);
    else if (obs.verdict === "inconclusive") c.moveCase(caseId, "inconclusive", `lab inconclusive: ${obs.verdictReason}`);
    else if (rec.hook !== null && obs.hookReached === false) c.moveCase(caseId, "inconclusive", "hook not reached");
    else c.moveCase(caseId, "checking", `exercise finished with verdict ${obs.verdict}`);
    return obs.verdict;
  });

  add("run_reproduction", examineKey, CASE_PROPS, async (a) => {
    const caseId = argStr(a, "caseId");
    const rec = needCase(caseId);
    if (rec.phase !== "checking") return `skipped:${rec.phase}`;
    const first = findObs(caseId, "exercise", 1);
    if (!first) throw new Error(`case ${caseId} has no exercise observation`);
    if (first.verdict === "pass") {
      c.moveCase(caseId, "passed", "exercise passed: every invariant held");
      return "pass";
    }
    if (first.verdict !== "fail") {
      c.moveCase(caseId, "inconclusive", `exercise verdict ${first.verdict}: ${first.verdictReason}`);
      return first.verdict;
    }
    const expected = violatedOf(first).join(",");
    const runs: Observation[] = [first];
    for (const attempt of [2, 3]) {
      runs.push(
        await c.labOp({
          c: rec,
          kind: "exercise",
          attempt,
          revision: "baseline",
          sourceDir: c.resolved.sourceDir,
          artifactDir: c.caseDir(caseId),
          scenario: caseId,
          phase: "reproduction",
        }),
      );
    }
    const same = runs.every((o) => o.verdict === "fail" && violatedOf(o).join(",") === expected);
    if (same) {
      c.moveCase(caseId, "reproduced", `reproduced in ${runs.length} of ${runs.length} runs: violated ${expected}`);
      return "reproduced";
    }
    c.moveCase(caseId, "inconclusive", `nondeterministic: ${runs.map((o) => `${o.verdict}[${violatedOf(o).join(",") || "-"}]`).join(" ")}`);
    return "inconclusive";
  });

  add("record_evidence", examineKey, CASE_PROPS, (a) => {
    const caseId = argStr(a, "caseId");
    const rec = needCase(caseId);
    if (!isTerminal(rec.phase)) return `skipped:${rec.phase}`;
    const run = c.run();
    const control = findObs(caseId, "control", 1);
    const exercises = c.store.observations.list(caseId).filter((o) => o.kind === "exercise" && o.revision === "baseline");
    const first = exercises.find((o) => o.attempt === 1);
    const shown = exercises.find((o) => o.verdict === "fail") ?? first;
    const violated = shown ? violatedOf(shown) : [];
    const reason = rec.transitions.at(-1)?.reason ?? rec.phase;
    const replayRecipe = `node apps/runner/src/cli.ts replay --run ${run.runId} --case ${caseId} --revision baseline`;

    let findingId: string | null = null;
    if (rec.phase === "reproduced") {
      const fingerprint = findingFingerprint({
        target: run.target,
        hook: rec.hook,
        invariants: violated,
        deliveryPattern: rec.deliveryPattern,
      });
      const known = c.store.findings.list().find((f) => f.fingerprint === fingerprint);
      if (known?.reproductionCaseIds.includes(caseId)) {
        findingId = known.findingId;
      } else {
        const draft: Finding = {
          schemaVersion: SCHEMA_VERSION,
          runId: run.runId,
          at: c.now(),
          correlationId: clip(fingerprint, 128),
          findingId: newId("fnd"),
          fingerprint,
          caseId,
          controlResult: control ? (control.verdict === "pass" ? "pass" : "fail") : "not-run",
          violatedInvariants: violated,
          hook: rec.hook,
          reproductions: exercises.filter((o) => o.verdict === "fail").length,
          reproductionCaseIds: [caseId],
          evidencePaths: [c.rel(evidencePath(caseId))],
          replayCommand: clip(replayRecipe, 500),
          summary: clip(reason, 2000),
          businessImpact: "",
          status: "open",
        };
        const { finding, created } = c.store.findings.upsertByFingerprint(draft);
        findingId = finding.findingId;
        c.emit({
          actor: "examiner",
          action: created ? "finding.opened" : "finding.duplicate",
          status: created ? "failed" : "info",
          caseId,
          findingId,
          correlationId: caseId,
          detail: {
            fingerprint,
            violated: violated.join(","),
            reproductions: finding.reproductions,
            caseIds: finding.reproductionCaseIds.length,
          },
        });
      }
    }
    let decidedBy: "model" | "policy" = "policy";
    try {
      decidedBy =
        (readJson(join(c.caseDir(caseId), "plan.json")) as { decidedBy?: "model" | "policy" }).decidedBy === "model" ? "model" : "policy";
    } catch {
      // plan.json is informational
    }
    const toCounts = (o: Observation | undefined): { orderId: string; charges: number; orders: number; receipts: number }[] =>
      (o?.counts ?? []).map((n) => ({ orderId: n.orderId, charges: n.charges, orders: n.orders, receipts: n.receipts }));
    const logs = existsSync(c.caseDir(caseId))
      ? readdirSync(c.caseDir(caseId)).filter((f) => f === "executions.jsonl" || f.startsWith("observation-"))
      : [];
    const bundle = parseRecord(EvidenceBundle, {
      schemaVersion: SCHEMA_VERSION,
      runId: run.runId,
      at: c.now(),
      correlationId: caseId,
      caseId,
      findingId,
      verdict: rec.phase === "passed" ? "pass" : rec.phase,
      verdictReason: clip(reason, 1000),
      controlVerdict: control?.verdict ?? "not-run",
      reproductions: exercises.filter((o) => o.verdict === "fail").length,
      observed: toCounts(shown),
      expected: rec.inputs.map((o) => ({
        orderId: o.orderId,
        ...(o.paymentToken === "tok_decline" ? { charges: 0, orders: 0, receipts: 0 } : { charges: 1, orders: 1, receipts: 1 }),
      })),
      violated,
      replayRecipe: clip(replayRecipe, 500),
      logPaths: logs.map((f) => `cases/${caseId}/${f}`),
      analysis: null,
      decidedBy,
    });
    mkdirSync(c.caseDir(caseId), { recursive: true });
    writeFileAtomic(evidencePath(caseId), `${JSON.stringify(bundle, null, 2)}\n`);
    return `evidence:${rec.phase}`;
  });

  // ---------------------------------------------------------------------------------------------
  // Analyze
  // ---------------------------------------------------------------------------------------------

  add("examiner_context", analyzeKey, CASE_PROPS, (a) => {
    const caseId = argStr(a, "caseId");
    const rec = needCase(caseId);
    const ev = readEvidence(caseId);
    return buildRolePrompt("examiner", {
      caseId,
      hook: rec.hook,
      deliveryPattern: rec.deliveryPattern,
      verdict: ev.verdict,
      violated: ev.violated,
      counts: ev.observed,
      inputs: rec.inputs.map((o) => ({ orderId: o.orderId })),
    });
  });

  add("record_analysis", analyzeKey, { ...CASE_PROPS, envelope: "string" }, (a) => {
    const caseId = argStr(a, "caseId");
    const ev = readEvidence(caseId);
    if (ev.analysis !== null) return "exists";
    const { decision, decidedBy, fallbackReason } = parseEnvelope("examiner", argStr(a, "envelope"));
    c.noteDecision("examiner", decidedBy, fallbackReason);
    writeFileAtomic(evidencePath(caseId), `${JSON.stringify({ ...ev, analysis: decision, decidedBy }, null, 2)}\n`);
    const finding = c.store.findings.list().find((f) => f.reproductionCaseIds.includes(caseId));
    if (finding && finding.businessImpact === "") {
      c.store.findings.update(finding.findingId, { summary: decision.summary, businessImpact: decision.businessImpact });
    }
    c.emit({
      actor: "examiner",
      action: "analysis.recorded",
      status: "ok",
      caseId,
      findingId: finding?.findingId ?? null,
      correlationId: caseId,
      detail: { decidedBy, fallbackReason, verdict: ev.verdict },
    });
    return "recorded";
  });

  // ---------------------------------------------------------------------------------------------
  // Repair
  // ---------------------------------------------------------------------------------------------

  const needCandidate = (a: JsonObject): Candidate => {
    const cand = c.store.candidates.get(argStr(a, "candidateId"));
    if (!cand) throw new Error(`unknown candidate ${argStr(a, "candidateId")}`);
    return cand;
  };
  const repairOp = (cand: Candidate, attempt: number) => ({
    scenario: cand.candidateId,
    phase: "repair",
    operation: "repair.request",
    attempt,
  });
  const worktreeOf = (cand: Candidate, attempt: number): string | null => {
    const result = c.store.journal.get(journalKey(c.store, repairOp(cand, attempt)))?.result as { worktree?: string | null } | undefined;
    return result?.worktree ?? null;
  };
  const setFindingStatus = (findingId: string, status: Finding["status"]): void => {
    if (c.store.findings.get(findingId)?.status !== status) c.store.findings.update(findingId, { status });
  };

  /** Why the previous attempt went back to editing. After a failed gate this is the list of failed conditions and issues. */
  const previousFailures = (cand: Candidate, attempt: number, forGate: (gate: GateEvidence) => string): string[] =>
    attempt < 2
      ? []
      : cand.transitions
          .filter((t) => t.to === "editing" && t.attempt === attempt)
          .map((t) =>
            t.from === "quality_pending" && cand.gate?.status === "failed" ? clip(`${t.reason}\n${forGate(cand.gate)}`, 3500) : t.reason,
          );

  add("maintainer_context", repairKey, REPAIR_PROPS, (a) => {
    const finding = c.store.findings.get(argStr(a, "findingId"));
    if (!finding) throw new Error("unknown finding");
    const cand = needCandidate(a);
    const attempt = argNum(a, "attempt");
    const previousAttempts = previousFailures(cand, attempt, gateFeedback).map((failure) => ({ attempt: attempt - 1, failure }));
    return buildRolePrompt("maintainer", {
      findingId: finding.findingId,
      fingerprint: finding.fingerprint,
      hook: finding.hook,
      violated: finding.violatedInvariants,
      editablePaths: c.resolved.manifest.editablePaths,
      previousAttempts,
    });
  });

  add("request_repair", repairKey, { ...REPAIR_PROPS, envelope: "string" }, async (a) => {
    const attempt = argNum(a, "attempt");
    let cand = needCandidate(a);
    if (cand.attempt !== attempt) return `skipped:attempt-${cand.attempt}`;
    const finding = c.store.findings.get(cand.findingId);
    if (!finding) throw new Error(`unknown finding ${cand.findingId}`);
    const { decision, decidedBy, fallbackReason } = parseEnvelope("maintainer", argStr(a, "envelope"));
    c.noteDecision("maintainer", decidedBy, fallbackReason);
    const op = repairOp(cand, attempt);
    const first = !c.store.journal.get(journalKey(c.store, op));
    // Attempt 2 starts in editing. A repair that was already requested keeps its result.
    if (first && decision.strategy === "needs-human" && (cand.state === "proposed" || cand.state === "editing")) {
      c.store.candidates.transition(cand.candidateId, "needs_human", `maintainer chose needs-human: ${decision.rationale}`, attempt);
      setFindingStatus(finding.findingId, "needs-human");
      c.emit({
        actor: "maintainer",
        action: "repair.proposed",
        status: "blocked",
        findingId: finding.findingId,
        candidateId: cand.candidateId,
        correlationId: cand.candidateId,
        detail: { strategy: decision.strategy, decidedBy, fallbackReason, attempt },
      });
      return "needs-human";
    }
    if (cand.state === "proposed") {
      c.store.candidates.transition(cand.candidateId, "editing", `repair requested: ${decision.strategy}`, attempt);
      setFindingStatus(finding.findingId, "repair-proposed");
    } else if (cand.state !== "editing") {
      return `skipped:${cand.state}`;
    }
    if (first) {
      c.emit({
        actor: "maintainer",
        action: "repair.proposed",
        status: "started",
        findingId: finding.findingId,
        candidateId: cand.candidateId,
        correlationId: cand.candidateId,
        detail: {
          strategy: decision.strategy,
          rationale: clip(decision.rationale, 500),
          files: decision.filesToTouch.join(","),
          decidedBy,
          fallbackReason,
          attempt,
        },
      });
    }
    const repair = c.deps.repair;
    if (!repair) {
      c.store.candidates.transition(cand.candidateId, "needs_human", "repair capability unavailable", attempt);
      return "unavailable";
    }
    const sandboxRoot = join(c.runDir, "repairs", cand.candidateId);
    mkdirSync(sandboxRoot, { recursive: true });
    const evidence = (() => {
      try {
        const ev = readEvidence(finding.caseId);
        return JSON.stringify({
          verdict: ev.verdict,
          reason: ev.verdictReason,
          violated: ev.violated,
          observed: ev.observed,
          replay: ev.replayRecipe,
          analysis: ev.analysis,
        });
      } catch {
        return JSON.stringify({ summary: finding.summary, violated: finding.violatedInvariants });
      }
    })();
    const previous = previousFailures(cand, attempt, (gate) => followUpPrompt(gate, cand.candidateSha ?? "unknown"));
    const packet = JSON.stringify({ evidence: JSON.parse(evidence) as unknown, decision, previousFailures: previous });
    const req: RepairRequest = {
      runId: c.run().runId,
      findingId: finding.findingId,
      candidateId: cand.candidateId,
      attempt,
      baseSha: c.run().baseSha,
      repoRoot: c.resolved.sourceDir,
      sandboxRoot,
      editablePaths: c.resolved.manifest.editablePaths,
      protectedPaths: c.resolved.manifest.protectedPaths,
      evidencePacket: packet.length <= 8000 ? packet : clip(JSON.stringify({ decision, previousFailures: previous }), 8000),
      timeoutS: 600,
    };
    const result = await runJournaled<{ candidate: Candidate | null; worktree: string | null; error: string | null }>(
      c.jctx,
      {
        ...op,
        intent: { findingId: finding.findingId, strategy: decision.strategy },
        candidateId: cand.candidateId,
        findingId: finding.findingId,
        actor: "maintainer",
      },
      async () => {
        let r: RepairResult;
        try {
          r = await repair(req);
        } catch (err) {
          return { candidate: null, worktree: null, error: err instanceof Error ? err.message.slice(0, 400) : String(err) };
        }
        c.barrier("repair-complete", { candidateId: cand.candidateId, attempt });
        return { candidate: r.candidate, worktree: r.worktree, error: null };
      },
      async () => {
        try {
          const stored = parseRecord(Candidate, readJson(join(sandboxRoot, "candidate.json")));
          const worktree = repairWorktreePath(sandboxRoot, cand.candidateId, attempt, c.deps.fixture);
          // A failed repair has no worktree by design; its stored outcome is still the result of this attempt.
          const failed = stored.state === "rejected" || stored.state === "needs_human";
          if (stored.candidateId === cand.candidateId && stored.attempt === attempt && (failed || existsSync(worktree))) {
            return { kind: "completed", result: { candidate: stored, worktree: failed ? null : worktree, error: null } };
          }
        } catch {
          // no durable result of this attempt
        }
        return { kind: "retry", reason: "no durable candidate.json for this attempt" };
      },
    );
    cand = needCandidate(a);
    // No commit means nothing to replay. A second attempt is not possible either: the contract has no path from editing
    // to a next attempt, so the candidate goes to a person with the real outcome.
    const fail = (reason: string): string => {
      c.emit({
        actor: "maintainer",
        action: "repair.completed",
        status: "failed",
        findingId: finding.findingId,
        candidateId: cand.candidateId,
        correlationId: cand.candidateId,
        detail: { attempt, candidateSha: null, reason: clip(reason, 480) },
      });
      c.store.candidates.transition(cand.candidateId, "needs_human", clip(reason, 480), attempt);
      setFindingStatus(finding.findingId, "needs-human");
      return "failed";
    };
    if (!result.candidate) {
      const reason = `repair failed: ${result.error ?? "no candidate returned"}`;
      // Commit and patch fields still describe the previous attempt, if there was one.
      const none = { candidateSha: null, branch: null, patchHash: null, patchPath: null, changedFiles: [], linesChanged: 0 };
      cand = c.store.candidates.put({ ...cand, ...none, limitations: [...cand.limitations, clip(reason, 500)] });
      return fail(reason);
    }
    const r = result.candidate;
    const manifest = c.resolved.manifest;
    // The repair worker reports files relative to the git checkout; the manifest is relative to the target source.
    const filePrefix = c.deps.fixture ? null : sourcePrefixOf(c.resolved.sourceDir);
    const violations = [
      ...r.policyViolations,
      ...pathPolicyViolations(r.changedFiles, filePrefix, manifest.editablePaths, manifest.protectedPaths),
    ];
    c.store.candidates.put({
      ...cand,
      parentSha: r.parentSha,
      candidateSha: r.candidateSha,
      branch: r.branch,
      patchHash: r.patchHash,
      patchPath: r.patchPath,
      changedFiles: r.changedFiles,
      linesChanged: r.linesChanged,
      editor: r.editor,
      policyViolations: violations,
      regressionTest: r.regressionTest,
      limitations: r.limitations,
      recommendedAction: r.recommendedAction,
    });
    if (violations.length > 0) {
      c.store.candidates.transition(cand.candidateId, "rejected", `policy violations: ${violations.join("; ")}`, attempt);
      setFindingStatus(finding.findingId, "needs-human");
      return "rejected";
    }
    if (r.state === "rejected" || r.state === "needs_human")
      return fail(`repair failed: ${[r.transitions.at(-1)?.reason, r.limitations.at(-1)].filter(Boolean).join("; ") || r.state}`);
    if (r.candidateSha === null) return fail("candidate has no commit to replay");
    c.emit({
      actor: "maintainer",
      action: "repair.completed",
      status: "ok",
      findingId: finding.findingId,
      candidateId: cand.candidateId,
      correlationId: cand.candidateId,
      detail: { attempt, candidateSha: r.candidateSha, changedFiles: r.changedFiles.join(","), linesChanged: r.linesChanged },
    });
    return "ok";
  });

  let prefix: string | null | undefined;

  /**
   * The earlier problem cases of one attempt: by case ID, from the other findings. Journaled, because findings opened
   * before a resume must not change which replays this attempt has to pass.
   */
  const earlierCaseIds = async (cand: Candidate, attempt: number): Promise<string[]> => {
    const selection = await runJournaled<{ caseIds: string[] }>(
      c.jctx,
      {
        scenario: cand.candidateId,
        phase: "replay",
        operation: "replay.select",
        attempt,
        intent: { findingId: cand.findingId },
        candidateId: cand.candidateId,
        findingId: cand.findingId,
        actor: "maintainer",
      },
      async () => ({
        caseIds: c.store.findings
          .list()
          .filter((f) => f.findingId !== cand.findingId)
          .flatMap((f) => f.reproductionCaseIds)
          .sort()
          .slice(0, MAX_EARLIER_CASES),
      }),
      async () => ({ kind: "retry", reason: "choosing replay cases has no external effect" }),
    );
    return selection.caseIds;
  };

  add("replay_candidate", repairKey, REPAIR_PROPS, async (a) => {
    const attempt = argNum(a, "attempt");
    let cand = needCandidate(a);
    if (cand.attempt !== attempt) return `skipped:attempt-${cand.attempt}`;
    if (cand.state === "editing")
      c.store.candidates.transition(cand.candidateId, "replaying", "replaying old and new inputs on the candidate revision", attempt);
    else if (cand.state !== "replaying") return `skipped:${cand.state}`;
    cand = needCandidate(a);
    const finding = c.store.findings.get(cand.findingId);
    const worktree = worktreeOf(cand, attempt);
    if (!finding || !worktree) {
      c.store.candidates.transition(cand.candidateId, "needs_human", "no candidate worktree to replay on", attempt);
      return "no-worktree";
    }
    // The replay observations must name the commit that ran, not the baseline the case was planned on.
    const sourceSha = cand.candidateSha;
    if (sourceSha === null) {
      c.store.candidates.transition(cand.candidateId, "needs_human", "candidate has no commit to replay", attempt);
      return "no-commit";
    }
    const base = needCase(finding.reproductionCaseIds[0] ?? finding.caseId);
    const sourceDir = candidateSourceDir(
      worktree,
      prefix === undefined ? (prefix = sourcePrefixOf(c.resolved.sourceDir)) : prefix,
      c.deps.fixture,
    );
    // These inputs are for the replay only: the case records and their datasets stay as they were.
    const replayCase = (label: string, from: CaseRecord, inputs: OrderInput[]) => ({ label, rec: { ...from, sourceSha, inputs } });
    const earlier = (await earlierCaseIds(cand, attempt)).map(needCase);
    // The original recipe runs last: readers take the latest candidate replay as the "after" of the finding.
    const replayCases = [
      replayCase("new-inputs", base, newOrdersFor(base, base.seed + 1000 * attempt + 1)),
      ...earlier.map((rec) => replayCase(`earlier-${rec.caseId}`, rec, withTwinOrder(rec.inputs))),
      replayCase("original", base, withTwinOrder(base.inputs)),
    ];
    const verification: Candidate["verification"] = [];
    const results: Record<string, string> = {};
    let failure: string | null = null;
    for (const { label, rec } of replayCases) {
      const common = {
        c: rec,
        attempt,
        revision: "candidate" as const,
        sourceDir,
        artifactDir: join(c.runDir, "repairs", cand.candidateId, "replay", String(attempt), label),
        scenario: `${base.caseId}:${cand.candidateId}:${label}`,
        candidateId: cand.candidateId,
        priority: 1,
      };
      const replay = await c.labOp({ ...common, kind: "replay", phase: "replay" });
      const control = await c.labOp({ ...common, kind: "control", phase: "replay-control" });
      const worst = VERDICT_RANK[control.verdict] > VERDICT_RANK[replay.verdict] ? control : replay;
      verification.push({ caseId: rec.caseId, attempt, verdict: worst.verdict });
      results[label] = `replay=${replay.verdict} control=${control.verdict}`;
      if (worst.verdict !== "pass") failure ??= `${label}: ${worst.verdictReason}`;
    }
    cand = needCandidate(a);
    // Replacing this attempt's entries keeps a re-run after a crash from duplicating them.
    cand = c.store.candidates.put({ ...cand, verification: [...cand.verification.filter((v) => v.attempt !== attempt), ...verification] });
    const passed = finalReplayPassed(cand);
    c.emit({
      actor: "maintainer",
      action: "replay.finished",
      status: passed ? "ok" : "failed",
      findingId: finding.findingId,
      candidateId: cand.candidateId,
      caseId: base.caseId,
      correlationId: cand.candidateId,
      detail: { attempt, ...results, reason: failure?.slice(0, 300) ?? null },
    });
    if (passed) {
      c.store.candidates.transition(
        cand.candidateId,
        "quality_pending",
        "every replay and control passed on the candidate revision",
        attempt,
      );
    } else if (attempt < c.config.limits.maxRepairAttempts) {
      c.store.candidates.transition(cand.candidateId, "editing", `replay failed on attempt ${attempt}: ${failure}`.slice(0, 480), attempt);
    } else {
      c.store.candidates.transition(
        cand.candidateId,
        "needs_human",
        `replay failed on the final attempt: ${failure}`.slice(0, 480),
        attempt,
      );
    }
    return passed ? "pass" : "fail";
  });

  /** Push the commit of this attempt and make sure that its draft pull request exists. Returns why not, or null. */
  const publishAttempt = async (cand: Candidate, attempt: number): Promise<string | null> => {
    const publish = c.deps.publish;
    if (!c.publishEnabled() || !publish || cand.candidateSha === null) return null;
    const { pr, error } = await runJournaled<{ pr: Published | null; error: string | null }>(
      c.jctx,
      {
        scenario: cand.candidateId,
        phase: "publish",
        operation: "pr.publish",
        attempt,
        intent: { candidateSha: cand.candidateSha },
        candidateId: cand.candidateId,
        findingId: cand.findingId,
        actor: "controller",
      },
      async (recordRef) => {
        try {
          const done = await publish(cand, c.store.findings.get(cand.findingId));
          recordRef(done.url);
          return { pr: done, error: null };
        } catch (err) {
          return { pr: null, error: clip(err instanceof Error ? err.message : String(err), 400) };
        }
      },
      async () => ({ kind: "retry", reason: "publishing looks up the branch and the pull request before it makes them" }),
    );
    if (pr) c.store.candidates.put({ ...cand, prUrl: pr.url });
    c.emit({
      actor: "controller",
      action: pr ? "pr.published" : "pr.refused",
      status: pr ? "ok" : "blocked",
      findingId: cand.findingId,
      candidateId: cand.candidateId,
      correlationId: cand.candidateId,
      detail: { attempt, candidateSha: cand.candidateSha, prUrl: pr?.url ?? null, branch: pr?.branch ?? null, reason: error },
    });
    return error;
  };

  add("check_gate", repairKey, REPAIR_PROPS, async (a) => {
    const attempt = argNum(a, "attempt");
    let cand = needCandidate(a);
    if (cand.attempt !== attempt || cand.state !== "quality_pending") return `skipped:${cand.state}`;
    const refused = await publishAttempt(cand, attempt);
    cand = needCandidate(a);
    const gate = refused === null ? c.deps.gate : null;
    const evidence = await runJournaled<GateEvidence>(
      c.jctx,
      {
        scenario: cand.candidateId,
        phase: "gate",
        operation: "gate.check",
        attempt,
        intent: { candidateSha: cand.candidateSha },
        candidateId: cand.candidateId,
        findingId: cand.findingId,
        actor: "maintainer",
      },
      async () =>
        gate
          ? GateEvidence.parse(await gate(cand))
          : {
              status: "unavailable",
              revision: null,
              projectKey: null,
              branch: cand.branch,
              pullRequest: null,
              analysisId: null,
              url: null,
              conditions: [],
              issues: [],
              checkedAt: c.now(),
              detail: refused === null ? "no quality gate checker is configured" : clip(`not published: ${refused}`, 500),
            },
      async () => ({ kind: "retry", reason: "gate checks are read-only" }),
    );
    cand = needCandidate(a);
    // Evidence for another revision is stale, never a pass (T18).
    const mismatch = evidence.revision === null || evidence.revision !== cand.candidateSha;
    const gateResult: GateEvidence =
      (evidence.status === "passed" || evidence.status === "failed") && mismatch
        ? {
            ...evidence,
            status: "stale",
            detail: clip(
              `stale: evidence is for ${evidence.revision ?? "no revision"}, candidate is ${cand.candidateSha ?? "unknown"}`,
              500,
            ),
          }
        : evidence;
    if (cand.gate?.checkedAt !== gateResult.checkedAt || cand.gate?.status !== gateResult.status) {
      cand = c.store.candidates.put({ ...cand, gate: gateResult, gateHistory: [...cand.gateHistory, gateResult] });
    }
    c.emit({
      actor: "sonar",
      action: "gate.checked",
      status: gateResult.status === "passed" ? "ok" : gateResult.status === "failed" ? "failed" : "info",
      findingId: cand.findingId,
      candidateId: cand.candidateId,
      correlationId: cand.candidateId,
      detail: { status: gateResult.status, attempt, detail: gateResult.detail },
    });
    if (gateResult.status === "passed" && !finalReplayPassed(cand)) {
      c.store.candidates.transition(
        cand.candidateId,
        "needs_human",
        "quality gate passed, but the replays of this attempt did not",
        attempt,
      );
    } else if (gateResult.status === "passed") {
      c.store.candidates.put({ ...cand, recommendedAction: "Review and merge the patch; the quality gate passed" });
      c.store.candidates.transition(cand.candidateId, "ready_for_review", "quality gate passed", attempt);
    } else if (gateResult.status === "failed") {
      if (attempt < c.config.limits.maxRepairAttempts)
        c.store.candidates.transition(cand.candidateId, "editing", "quality gate failed; trying a second approach", attempt);
      else c.store.candidates.transition(cand.candidateId, "needs_human", "quality gate failed on the final attempt", attempt);
    } else {
      c.store.candidates.put({ ...cand, recommendedAction: `Review the patch; quality gate ${gateResult.status}` });
    }
    return gateResult.status;
  });

  add("record_review", repairKey, REPAIR_PROPS, async (a) => {
    const attempt = argNum(a, "attempt");
    let cand = needCandidate(a);
    if (cand.attempt !== attempt) return `skipped:attempt-${cand.attempt}`;
    const status: Finding["status"] =
      cand.state === "ready_for_review"
        ? "repaired"
        : cand.state === "needs_human" || cand.state === "rejected"
          ? "needs-human"
          : "repair-proposed";
    setFindingStatus(cand.findingId, status);
    const client = c.deps.prClient;
    if (c.publishEnabled() && client && cand.state === "ready_for_review" && cand.branch && cand.prUrl === null) {
      const branch = cand.branch;
      const url = await runJournaled<{ url: string }>(
        c.jctx,
        {
          scenario: cand.candidateId,
          phase: "publish",
          operation: "pr.create",
          attempt,
          intent: { branch },
          candidateId: cand.candidateId,
          findingId: cand.findingId,
          actor: "controller",
        },
        async (recordRef) => {
          const created = await client.createDraft({
            branch,
            title: clip(`Encore: fix for ${c.store.findings.get(cand.findingId)?.fingerprint ?? cand.findingId}`, 200),
            body: clip(cand.recommendedAction ?? "Candidate repair verified by Encore.", 4000),
          });
          c.barrier("pr-create", { candidateId: cand.candidateId, url: created });
          recordRef(created);
          return { url: created };
        },
        async () => {
          const existing = await client.findByHead(branch);
          return existing
            ? { kind: "completed", result: { url: existing } }
            : { kind: "retry", reason: "no pull request exists for the branch" };
        },
      );
      cand = c.store.candidates.put({ ...needCandidate(a), prUrl: url.url });
    }
    c.emit({
      actor: "maintainer",
      action: "review.recorded",
      status: cand.state === "ready_for_review" ? "ok" : "info",
      findingId: cand.findingId,
      candidateId: cand.candidateId,
      correlationId: cand.candidateId,
      detail: { state: cand.state, attempt, gate: cand.gate?.status ?? "none", findingStatus: status, prUrl: cand.prUrl },
    });
    return `${cand.state}`;
  });

  return defs;
}
