// FIXTURE: development/test only, never qualifying.
// Acceptance rules (PRD 10.2) checked through the whole coordinator: what must NOT become a finding, a repair or a verified result.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LabAdapter, Observation } from "@encore/contracts";
import { startRun } from "../src/index.ts";
import { H2_SINGLE, makeHarness, scriptedScout } from "./helpers/harness.ts";
import type { HarnessOptions } from "./helpers/harness.ts";

// Same budget as coordinator.unit.test.ts: each test runs a whole coordinator pipeline.
vi.setConfig({ testTimeout: 30_000 });

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "encore-acceptance-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

type RunCaseOptions = Parameters<LabAdapter["runCase"]>[0];

/** One case through the coordinator; `alter` changes what the fixture lab observed. */
async function oneCase(opts: HarnessOptions, alter?: (o: RunCaseOptions, seen: Observation) => Observation) {
  const h = makeHarness({ scripted: scriptedScout(H2_SINGLE), ...opts });
  if (alter) {
    const inner = h.lab.runCase.bind(h.lab);
    h.lab.runCase = async (o) => alter(o, await inner(o));
  }
  const r = await startRun({ profile: "smoke", seed: 42, deps: h.deps, runsRoot: root, env: {}, limits: { maxCases: 1 } });
  const out = {
    status: r.status,
    phases: r.store.cases.list().map((c) => c.phase),
    findings: r.store.findings.list(),
    candidates: r.store.candidates.list(),
    repairCalls: h.repairCalls.length,
  };
  r.store.close();
  return out;
}

describe("T12: a run that did not exercise the failure proves nothing", () => {
  it.each(["inconclusive", "blocked"] as const)("an exercise that ends %s opens no finding and starts no repair", async (verdict) => {
    // The counts still show a double charge: only the verdict says that the evidence is not usable.
    const r = await oneCase({}, (o, seen) =>
      o.kind === "exercise" ? { ...seen, verdict, verdictReason: "scheduled hook H2 was never reached", hookReached: false } : seen,
    );
    expect(r.phases).toEqual([verdict]);
    expect(r.findings).toEqual([]);
    expect(r.candidates).toEqual([]);
    expect(r.repairCalls).toBe(0);
  });
});

describe("T06: a candidate must pass the replay and its no-fault control", () => {
  it("a candidate that breaks a normal run is not accepted even when the replay passes", async () => {
    const r = await oneCase({ gate: "passed" }, (o, seen) =>
      o.kind === "control" && o.caseRecord.revision === "candidate"
        ? { ...seen, verdict: "fail", verdictReason: "order B has no charge" }
        : seen,
    );
    expect(r.repairCalls).toBe(2);
    expect(r.candidates.map((c) => c.state)).toEqual(["needs_human"]);
    expect(r.candidates[0]?.gate).toBeNull();
    expect(r.findings.map((f) => f.status)).toEqual(["needs-human"]);
  });
});

describe("T18: only a passed gate for the candidate revision leads to review", () => {
  it.each(["pending", "unavailable", "stale", "unverified"] as const)("a %s gate stays visible and is never approval", async (gate) => {
    const r = await oneCase({ gate });
    expect(r.status).toBe("completed");
    expect(r.candidates).toHaveLength(1);
    const c = r.candidates[0];
    expect(c?.gate?.status).toBe(gate);
    expect(c?.state).toBe("quality_pending");
    expect(c?.prUrl).toBeNull();
    expect(r.findings.map((f) => f.status)).not.toContain("repaired");
  });
});
