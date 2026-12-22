// FIXTURE: development/test only, never qualifying.
// Resuming a run in which a workflow step threw: the process ended in order, so its units are "failed", not "running".
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TERMINAL_CASE_STATES } from "@encore/contracts";
import type { Candidate } from "@encore/contracts";
import { openRunStore } from "@encore/state";
import type { RunStore } from "@encore/state";
import { Coordinator } from "../src/coordinator.ts";
import { resumeRun, startRun } from "../src/index.ts";
import type { CoordinatorDeps } from "../src/deps.ts";
import { H2_SINGLE, makeHarness, scriptedScout } from "./helpers/harness.ts";
import type { Harness, HarnessOptions } from "./helpers/harness.ts";

vi.setConfig({ testTimeout: 30_000 });
/** A resume that has not ended by then hangs; a normal one needs one or two seconds. */
const RESUME_LIMIT_MS = 20_000;

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "encore-resume-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const runId = (): string => readdirSync(root)[0] ?? "";
const read = <T>(fn: (store: RunStore) => T): T => {
  const store = openRunStore(join(root, runId()), { readOnly: true });
  try {
    return fn(store);
  } finally {
    store.close();
  }
};
const reportJson = () =>
  JSON.parse(readFileSync(join(root, runId(), "report.json"), "utf8")) as { partial: boolean; totals: Record<string, number> };

/** A hook that throws the first `times` times the named step starts. */
function failing(tool: string, times = 1): NonNullable<CoordinatorDeps["toolHook"]> {
  let left = times;
  return (name) => {
    if (name === tool && left > 0) {
      left -= 1;
      throw new Error(`transient failure in ${tool}`);
    }
  };
}

type Limits = NonNullable<Parameters<typeof startRun>[0]["limits"]>;

/** Start a run that must fail, and leave it on disk as `encore run` would. */
async function failedRun(opts: HarnessOptions, limits: Limits, change?: (h: Harness) => void): Promise<Harness> {
  const h = makeHarness(opts);
  change?.(h);
  await expect(startRun({ profile: "smoke", seed: 1, env: {}, deps: h.deps, runsRoot: root, limits })).rejects.toThrow();
  expect(read((s) => s.runs.get()?.status)).toBe("failed");
  return h;
}

async function resume(h: Harness = makeHarness()): Promise<string> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`resume did not end in ${RESUME_LIMIT_MS} ms`)), RESUME_LIMIT_MS);
  });
  try {
    const r = await Promise.race([resumeRun({ runId: runId(), deps: h.deps, runsRoot: root, env: {} }), limit]);
    r.store.close();
    return r.status;
  } finally {
    clearTimeout(timer);
  }
}

/** Lab executions as the lab itself wrote them: one line for each run. */
function executions(): string[] {
  const cases = join(root, runId(), "cases");
  return readdirSync(cases).flatMap((id) => {
    const file = join(cases, id, "executions.jsonl");
    if (!existsSync(file)) return [];
    const lines = readFileSync(file, "utf8").trim().split("\n");
    return lines.map((l) => {
      const e = JSON.parse(l) as { caseId: string; kind: string; attempt: number; revision: string };
      return [e.caseId, e.kind, e.attempt, e.revision].join(":");
    });
  });
}

function expectNothingLeft(cases: number): void {
  read((s) => {
    expect(s.runs.get()?.status).toBe("completed");
    expect(s.cases.list()).toHaveLength(cases);
    for (const c of s.cases.list()) expect(TERMINAL_CASE_STATES, c.caseId).toContain(c.phase);
    expect(s.workflows.list().filter((w) => w.status !== "succeeded")).toEqual([]);
    expect(s.journal.list().filter((e) => e.status !== "completed")).toEqual([]);
  });
  expect(reportJson().partial).toBe(false);
  expect(reportJson().totals["casesFinished"]).toBe(cases);
}

describe("D-015: a unit that threw runs again on resume", () => {
  it.each(["persist_plan", "run_control", "run_exercise", "run_reproduction", "record_evidence", "record_analysis"])(
    "a failure in %s: the case is finished and completed work is not repeated",
    async (tool) => {
      await failedRun({ repair: false, toolHook: failing(tool) }, { maxCases: 2 });
      const before = read((s) => s.journal.list().filter((e) => e.status === "completed"));

      expect(await resume(makeHarness({ repair: false }))).toBe("completed");

      expectNothingLeft(2);
      const ran = executions();
      expect(new Set(ran).size, ran.join(" ")).toBe(ran.length);
      read((s) => {
        for (const e of before) expect(s.journal.get(e.key)).toEqual(e);
      });
    },
  );

  it("an operation that was interrupted is repeated under its original key", async () => {
    await failedRun({ repair: false }, { maxCases: 1 }, (h) => {
      const inner = h.lab.runCase.bind(h.lab);
      h.lab.runCase = async (o) => {
        if (o.kind === "exercise") throw new Error("the lab went away");
        return inner(o);
      };
    });
    const open = read((s) => s.journal.list().filter((e) => e.status === "begun"));
    expect(open).toHaveLength(1);

    expect(await resume(makeHarness({ repair: false }))).toBe("completed");
    expectNothingLeft(1);
    read((s) => expect(s.journal.get(open[0]?.key ?? "")).toMatchObject({ status: "completed", beginCount: 2 }));
  });

  it("a unit that fails again leaves the run failed, and a later resume can still finish it", async () => {
    await failedRun({ repair: false, toolHook: failing("run_exercise") }, { maxCases: 1 });
    await expect(resume(makeHarness({ repair: false, toolHook: failing("run_exercise") }))).rejects.toThrow("transient failure");
    read((s) => {
      expect(s.runs.get()?.status).toBe("failed");
      expect(s.cases.list().map((c) => c.phase)).toEqual(["control"]);
    });
    expect(existsSync(join(root, runId(), "report.json"))).toBe(false);

    expect(await resume(makeHarness({ repair: false }))).toBe("completed");
    expectNothingLeft(1);
  });

  it("a run with an operation that cannot be reconciled stays paused, never completed", async () => {
    await failedRun({ repair: false }, { maxCases: 1 }, (h) => {
      h.lab.runCase = async () => {
        throw new Error("the lab went away");
      };
    });
    const store = openRunStore(join(root, runId()));
    store.lease.acquire({ owner: "test" });
    store.journal.pause(store.journal.list()[0]?.key ?? "", "cannot tell what happened");
    store.lease.release();
    store.close();

    for (let i = 0; i < 2; i++) {
      await expect(resume(makeHarness({ repair: false }))).rejects.toThrow("cannot tell what happened");
      expect(read((s) => s.runs.get()?.status)).toBe("paused");
    }
  });

  it("refuses to resume when the checkpoint of a failed unit is corrupt, and records nothing", async () => {
    await failedRun({ repair: false, toolHook: failing("run_exercise") }, { maxCases: 1 });
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(root, runId(), "state.sqlite"));
    db.prepare("UPDATE checkpoints SET json='torn' WHERE workflow_key LIKE 'examine:%'").run();
    db.close();
    for (const f of readdirSync(join(root, runId(), "checkpoints"))) rmSync(join(root, runId(), "checkpoints", f));
    const before = read((s) => ({ seq: s.events.lastSeq(), run: s.runs.get(), workflows: s.workflows.list() }));
    await expect(resume(makeHarness({ repair: false }))).rejects.toThrow(/digest verification/);
    expect(read((s) => ({ seq: s.events.lastSeq(), run: s.runs.get(), workflows: s.workflows.list() }))).toEqual(before);
  });
});

/** Make the repair of `attempt` end as packages/repair ends a failed Tirion call: stored record, no commit, no worktree. */
function failTirion(h: Harness, attempt: 1 | 2, outcome: string): void {
  const repair = h.deps.repair;
  if (!repair) throw new Error("no repair");
  h.deps.repair = async (req) => {
    const r = await repair(req);
    if (req.attempt !== attempt) return r;
    const state = attempt === 1 ? ("rejected" as const) : ("needs_human" as const);
    const candidate: Candidate = {
      ...r.candidate,
      state,
      transitions: [{ from: "editing", to: state, at: r.candidate.at, reason: `tirion ${outcome}`, attempt }],
      candidateSha: null,
      branch: null,
      patchHash: null,
      patchPath: null,
      changedFiles: [],
      linesChanged: 0,
      editor: { ...r.candidate.editor, exitCode: 1, outcome },
      limitations: [`Tirion ${outcome}: the call gave no result; partial diff saved`],
    };
    writeFileSync(join(req.sandboxRoot, "candidate.json"), JSON.stringify(candidate));
    rmSync(join(req.sandboxRoot, "worktree"), { recursive: true, force: true });
    return { candidate, worktree: null };
  };
}

/** Repair requests as the fixture repair wrote them: the attempt number of each. */
const repairCalls = (candidateId: string): number[] =>
  readFileSync(join(root, runId(), "repairs", candidateId, "calls.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => (JSON.parse(l) as { attempt: number }).attempt);

const onlyCandidate = (): Candidate => {
  const all = read((s) => s.candidates.list());
  expect(all).toHaveLength(1);
  return all[0] as Candidate;
};
const eventsOf = (action: string) => read((s) => s.events.after(0, 100_000).filter((e) => e.action === action));

describe("D-014: a failed Tirion call is not a completed repair", () => {
  const start = async (h: Harness): Promise<void> => {
    const r = await startRun({ profile: "smoke", seed: 42, env: {}, deps: h.deps, runsRoot: root, limits: { maxCases: 1 } });
    r.store.close();
    expect(r.status).toBe("completed");
  };

  // "failed" is how packages/repair classifies a used-up quota and a missing permission.
  it.each(["timeout", "connection-lost", "malformed", "refusal", "failed", "bad-command", "spawn-error"])(
    "%s on the first attempt ends in needs_human with the outcome recorded",
    async (outcome) => {
      const h = makeHarness({ scripted: scriptedScout(H2_SINGLE) });
      failTirion(h, 1, outcome);
      await start(h);

      const cand = onlyCandidate();
      expect(cand).toMatchObject({ state: "needs_human", attempt: 1, candidateSha: null, verification: [], editor: { outcome } });
      expect(cand.transitions.map((t) => t.to)).toEqual(["editing", "needs_human"]);
      expect(cand.transitions.at(-1)?.reason).toContain(`tirion ${outcome}`);
      expect(cand.limitations.join()).toContain(`Tirion ${outcome}`);
      expect(repairCalls(cand.candidateId)).toEqual([1]);
      const done = eventsOf("repair.completed");
      expect(done.map((e) => e.status)).toEqual(["failed"]);
      expect(done[0]?.detail).toMatchObject({ attempt: 1, candidateSha: null });
      expect(String(done[0]?.detail["reason"])).toContain(outcome);
      expect(eventsOf("replay.finished")).toEqual([]);
      expect(read((s) => s.findings.list().map((f) => f.status))).toEqual(["needs-human"]);
    },
  );

  it("a failure on the second attempt keeps the result of the first and does not start a third", async () => {
    const h = makeHarness({ scripted: scriptedScout(H2_SINGLE), failFirstAttempt: true });
    failTirion(h, 2, "timeout");
    await start(h);
    const cand = onlyCandidate();
    expect(cand).toMatchObject({ state: "needs_human", attempt: 2, candidateSha: null });
    expect(cand.transitions.map((t) => t.to)).toEqual(["editing", "replaying", "editing", "needs_human"]);
    // D-017: attempt 1 replays the new-inputs case and the original case; both failed, and attempt 2 never replayed.
    expect(cand.verification.map((v) => `${v.attempt}:${v.verdict}`)).toEqual(["1:fail", "1:fail"]);
    expect(repairCalls(cand.candidateId)).toEqual([1, 2]);
    expect(eventsOf("repair.completed").map((e) => e.status)).toEqual(["ok", "failed"]);
  });

  it("a repair that throws is recorded as failed with its error", async () => {
    const h = makeHarness({ scripted: scriptedScout(H2_SINGLE) });
    h.deps.repair = async () => {
      throw new Error("permission denied: sandbox");
    };
    await start(h);
    const cand = onlyCandidate();
    expect(cand.state).toBe("needs_human");
    expect(cand.limitations.join()).toContain("permission denied: sandbox");
    expect(eventsOf("repair.completed").map((e) => [e.status, e.detail["reason"]])).toEqual([
      ["failed", expect.stringContaining("permission denied: sandbox")],
    ]);
  });
});

describe("D-021: a repair that was interrupted is finished on resume", () => {
  // The Scout admits one case at a time and waits for a candidate that is not verified yet.
  const limits = { maxCases: 8, maxWaitingCases: 1 };

  it.each(["maintainer_context", "request_repair", "replay_candidate", "check_gate", "record_review"])(
    "a failure in %s: the attempt is finished without a second Tirion call",
    async (tool) => {
      await failedRun({ toolHook: failing(tool) }, limits);
      const before = onlyCandidate();
      expect(before.attempt).toBe(1);

      expect(await resume()).toBe("completed");

      expectNothingLeft(8);
      const after = read((s) => s.candidates.get(before.candidateId)) as Candidate;
      expect(["quality_pending", "ready_for_review"]).toContain(after.state);
      expect(after.attempt).toBe(1);
      expect(after.transitions.filter((t) => t.to === "editing")).toHaveLength(1);
      expect(repairCalls(before.candidateId)).toEqual([1]);
      expect(eventsOf("repair.proposed").filter((e) => e.candidateId === before.candidateId)).toHaveLength(1);
    },
  );

  it.each([
    ["with a commit", null, 1],
    ["without a commit", "timeout", 1],
    ["without a commit on the second attempt", "timeout", 2],
  ] as const)("a result that was stored %s before the journal entry closed is used, not requested again", async (_, outcome, attempt) => {
    // The step stops between the durable candidate.json and the journal entry.
    let stops = 0;
    const barrier = vi.spyOn(Coordinator.prototype, "barrier").mockImplementation((point, info) => {
      if (point !== "repair-complete" || info?.["attempt"] !== attempt || stops > 0) return;
      stops += 1;
      throw new Error("stopped after the result was stored");
    });
    try {
      await failedRun({ failFirstAttempt: attempt === 2 }, limits, (h) => {
        if (outcome) failTirion(h, attempt, outcome);
      });
    } finally {
      barrier.mockRestore();
    }
    expect(stops).toBe(1);
    const before = onlyCandidate();
    expect(before.state).toBe("editing");
    const calls = repairCalls(before.candidateId);

    expect(await resume()).toBe("completed");

    expectNothingLeft(8);
    expect(repairCalls(before.candidateId)).toEqual(calls);
    const after = read((s) => s.candidates.get(before.candidateId)) as Candidate;
    expect(after.attempt).toBe(attempt);
    expect(after.state).toBe(outcome ? "needs_human" : "quality_pending");
    if (outcome) expect(after.transitions.at(-1)?.reason).toContain(`tirion ${outcome}`);
  });

  it("a candidate that no unit owns goes to a person, and the Scout continues", async () => {
    await failedRun({ toolHook: failing("replay_candidate") }, limits);
    const { candidateId } = onlyCandidate();
    const store = openRunStore(join(root, runId()));
    store.lease.acquire({ owner: "test" });
    store.workflows.finish(`repair:${candidateId}:1`, "succeeded", null);
    store.lease.release();
    store.close();

    expect(await resume()).toBe("completed");
    expectNothingLeft(8);
    const after = read((s) => s.candidates.get(candidateId)) as Candidate;
    expect(after.state).toBe("needs_human");
    expect(after.transitions.at(-1)?.reason).toContain("no workflow unit owns");
    expect(read((s) => s.findings.get(after.findingId)?.status)).toBe("needs-human");
    expect(repairCalls(candidateId)).toEqual([1]);
  });
});
