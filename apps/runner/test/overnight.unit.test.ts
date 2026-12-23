// FIXTURE: development/test only, never qualifying.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi, afterEach, beforeEach, describe, expect, it } from "vitest";
import { TERMINAL_CASE_STATES } from "@encore/contracts";
import type { EventRecord } from "@encore/contracts";
import type { ModelProvider } from "@future-agi/omega-core";
import { createRun, startRun } from "../src/index.ts";
import { H2_SINGLE, makeHarness, scriptedScout } from "./helpers/harness.ts";
import type { HarnessOptions } from "./helpers/harness.ts";

// Each test runs a whole coordinator pipeline (several Omega workflows and fixture lab runs), which takes
// 1-4 s alone and longer when vitest runs files in parallel; 5 s is too tight for that.
vi.setConfig({ testTimeout: 60_000 });

// The window must leave room for at least two batches after the first plans, even when a loaded machine needs
// seconds to plan them: at 1.5 s / 200 ms the deadline could pass before any batch was admitted (D-028).
const DURATION_MS = 6000;
const BATCH_MS = 500;
const HEALTH_MS = 250;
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

describe("overnight scheduling", { timeout: 60_000 }, () => {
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
    // At least one a second. A loaded machine delays the timer, so the count is no measure of the interval (D-033).
    expect(ticks.length).toBeGreaterThanOrEqual(DURATION_MS / 1000);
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
  });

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
  });
});

describe("idle lanes between batches", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** An overnight run whose deadline is far away; `onWait` sees every idle poll. */
  async function idleRun(ms: number, onWait: (waiters: number) => void, env: NodeJS.ProcessEnv, maxCases: number) {
    const h = makeHarness();
    h.deps.idlePoll = { ms, onWait };
    return createRun({
      profile: "overnight",
      seed: 42,
      durationMs: 3_600_000,
      // The batch test fakes the heartbeat interval, so the lease must outlive the real idle time.
      leaseTtlMs: 3_600_000,
      limits: { maxCases },
      deps: h.deps,
      runsRoot: root,
      env,
    });
  }

  it("still starts a batch and completes after far more idle polls than the stack could chain", async () => {
    // Only intervals are faked, so the test decides when the batch timer fires; the idle polls use real timeouts.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const IDLE_POLLS = 30_000;
    const batchIntervalMs = 600_000;
    let polls = 0;
    let maxWaiters = 0;
    let idled = (): void => {};
    const longIdle = new Promise<void>((resolve) => {
      idled = resolve;
    });
    const onWait = (waiters: number): void => {
      maxWaiters = Math.max(maxWaiters, waiters);
      polls += 1;
      if (polls === IDLE_POLLS) idled();
    };
    const env = { ENCORE_BATCH_INTERVAL_MS: String(batchIntervalMs), ENCORE_HEALTH_INTERVAL_MS: String(batchIntervalMs) };
    const { coordinator, store, runDir } = await idleRun(1, onWait, env, 2 * CASES_PER_BATCH);
    const done = coordinator.runToCompletion();

    await Promise.race([longIdle, done]);
    expect(store.cases.list()).toHaveLength(CASES_PER_BATCH);
    for (const c of store.cases.list()) expect(TERMINAL_CASE_STATES).toContain(c.phase);
    vi.advanceTimersByTime(batchIntervalMs);

    expect((await done).status).toBe("completed");
    const events = store.events.after(0, 100_000);
    expect(actions(events, "batch.started")).toHaveLength(1);
    expect(actions(events, "plan.proposed")).toHaveLength(2 * CASES_PER_BATCH);
    expect(store.cases.list()).toHaveLength(2 * CASES_PER_BATCH);
    for (const c of store.cases.list()) expect(TERMINAL_CASE_STATES).toContain(c.phase);
    expect(existsSync(join(runDir, "report.json"))).toBe(true);
    expect(maxWaiters).toBe(3);
  }, 120_000);

  it("fails the run, without hanging, when a timer callback throws while every lane is idle", async () => {
    let allIdle = false;
    // The poll interval outlasts the test timeout: only the wake after the failure can end the run.
    const { coordinator, store } = await idleRun(
      600_000,
      (waiters) => {
        if (waiters === 3) allIdle = true;
      },
      { ENCORE_HEALTH_INTERVAL_MS: "20" },
      10,
    );
    const append = store.events.append.bind(store.events);
    let thrown = false;
    vi.spyOn(store.events, "append").mockImplementation((e) => {
      if (e.action === "health.tick" && allIdle && !thrown) {
        thrown = true;
        throw new Error("health tick boom");
      }
      return append(e);
    });

    await expect(coordinator.runToCompletion()).rejects.toThrow("health tick boom");
    expect(store.runs.get()?.status).toBe("failed");
    const failed = actions(store.events.after(0, 100_000), "run.failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.detail["reason"]).toBe("health tick boom");
  }, 15_000);
});
