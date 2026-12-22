// FIXTURE: development/test only, never qualifying.
// Resuming a run in which a workflow step threw: the process ended in order, so its units are "failed", not "running".
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TERMINAL_CASE_STATES } from "@encore/contracts";
import { openRunStore } from "@encore/state";
import type { RunStore } from "@encore/state";
import { resumeRun, startRun } from "../src/index.ts";
import type { CoordinatorDeps } from "../src/deps.ts";
import { makeHarness } from "./helpers/harness.ts";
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
