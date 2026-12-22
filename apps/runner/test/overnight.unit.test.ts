// FIXTURE: development/test only, never qualifying.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi, afterEach, beforeEach, describe, expect, it } from "vitest";
import { TERMINAL_CASE_STATES } from "@encore/contracts";
import type { EventRecord } from "@encore/contracts";
import type { ModelProvider } from "@future-agi/omega-core";
import { startRun } from "../src/index.ts";
import { H2_SINGLE, makeHarness, scriptedScout } from "./helpers/harness.ts";
import type { HarnessOptions } from "./helpers/harness.ts";

// Each test runs a whole coordinator pipeline (several Omega workflows and fixture lab runs), which takes
// 1-4 s alone and longer when vitest runs files in parallel; 5 s is too tight for that.
vi.setConfig({ testTimeout: 30_000 });

const DURATION_MS = 1500;
const BATCH_MS = 200;
const HEALTH_MS = 100;
// Upper bound for in-flight completion after the deadline; generous so a loaded CI machine still drains.
const GRACE_MS = 30_000;
const CASES_PER_BATCH = 2;

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "encore-runner-overnight-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function overnight(opts: HarnessOptions = {}) {
  const h = makeHarness({ lab: { delayMs: 20 }, ...opts });
  const result = await startRun({
    profile: "overnight",
    seed: 42,
    durationMs: DURATION_MS,
    deps: h.deps,
    runsRoot: root,
    env: {
      ENCORE_BATCH_INTERVAL_MS: String(BATCH_MS),
      ENCORE_HEALTH_INTERVAL_MS: String(HEALTH_MS),
      ENCORE_DRAIN_GRACE_MS: String(GRACE_MS),
    },
  });
  const events = result.store.events.after(0, 100_000);
  const record = result.store.runs.get();
  if (!record?.endedAt || !record.deadline) throw new Error("run has no end or no deadline");
  return {
    ...result,
    events,
    startedAt: Date.parse(record.startedAt),
    deadline: Date.parse(record.deadline),
    endedAt: Date.parse(record.endedAt),
  };
}

const actions = (events: EventRecord[], action: string): EventRecord[] => events.filter((e) => e.action === action);

function expectAdmissionClosedOnceAtDeadline(events: EventRecord[]): void {
  const closed = actions(events, "admission.closed");
  expect(closed).toHaveLength(1);
  expect(closed[0]?.detail["reason"]).toBe("deadline");
  const closedSeq = closed[0]?.seq ?? 0;
  expect(actions(events, "plan.proposed").filter((e) => e.seq > closedSeq)).toEqual([]);
}

describe("overnight scheduling", () => {
  it("admits cases in batches until the deadline, then drains and reports", async () => {
    const r = await overnight();
    const { store, events } = r;

    // Batches: opened by the controller, one batch interval apart.
    const batches = actions(events, "batch.started");
    expect(batches.length).toBeGreaterThanOrEqual(2);
    expect(batches.every((e) => e.actor === "controller")).toBe(true);
    const gaps = batches.slice(1).map((e, i) => Date.parse(e.at) - Date.parse(batches[i]?.at ?? ""));
    for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(BATCH_MS * 0.75);
    // The upper side is counted in health ticks, not ms: a loaded machine delays both timers alike.
    const ticksBetween = batches.slice(1).map((e, i) => {
      const from = batches[i]?.seq ?? 0;
      return actions(events, "health.tick").filter((t) => t.seq > from && t.seq < e.seq).length;
    });
    expect(Math.min(...ticksBetween)).toBeLessThanOrEqual(BATCH_MS / HEALTH_MS + 1);

    // Planned cases grow with the batches and never exceed the target in force when each was planned.
    let target = CASES_PER_BATCH;
    let planned = 0;
    for (const e of events) {
      if (e.action === "batch.started") {
        expect(e.detail["target"]).toBe(target + CASES_PER_BATCH);
        target += CASES_PER_BATCH;
      }
      if (e.action === "plan.proposed") {
        planned += 1;
        expect(planned).toBeLessThanOrEqual(target);
      }
    }
    expect(planned).toBeGreaterThan(CASES_PER_BATCH);

    // Health has its own actor and keeps ticking while the run is live.
    const ticks = actions(events, "health.tick");
    expect(ticks.length).toBeGreaterThanOrEqual(DURATION_MS / HEALTH_MS / 2);
    expect(events.filter((e) => e.actor === "health")).toEqual(ticks);
    for (const tick of ticks) {
      expect(tick.actor).toBe("health");
      expect(tick.caseId).toBeNull();
      for (const field of ["waiting", "activeLabs", "modelCalls"]) expect(tick.detail[field]).toEqual(expect.any(Number));
    }

    expectAdmissionClosedOnceAtDeadline(events);

    // Completed after the deadline with nothing left over.
    expect(r.status).toBe("completed");
    expect(store.runs.get()?.status).toBe("completed");
    expect(r.endedAt).toBeGreaterThanOrEqual(r.deadline);
    const cases = store.cases.list();
    expect(cases).toHaveLength(planned);
    for (const c of cases) expect(TERMINAL_CASE_STATES).toContain(c.phase);
    for (const f of ["report.json", "report.md", "report.html"]) expect(existsSync(join(r.runDir, f))).toBe(true);
    expect(actions(events, "report.written")).toHaveLength(1);

    // Real elapsed time.
    expect(r.endedAt - r.startedAt).toBeGreaterThanOrEqual(DURATION_MS);
    expect(events.filter((e) => Date.parse(e.at) > r.endedAt + 5_000)).toEqual([]);
  }, 20_000);

  it("closes admission only after the plan in flight at the deadline is recorded", async () => {
    // The first Scout call outlasts the whole run, so the deadline falls inside it while the other lanes are idle.
    const scout = scriptedScout(H2_SINGLE);
    const slow: ModelProvider = {
      ...scout,
      async generate(request) {
        await new Promise((resolve) => setTimeout(resolve, DURATION_MS + 200));
        return scout.generate(request);
      },
    };
    // A broken control blocks the case at once, which keeps the drain well inside the grace on a loaded machine.
    const r = await overnight({ scripted: slow, lab: { delayMs: 20, brokenControl: true } });
    expect(actions(r.events, "plan.proposed")).toHaveLength(1);
    expectAdmissionClosedOnceAtDeadline(r.events);
    expect(r.status).toBe("completed");
  }, 20_000);
});
