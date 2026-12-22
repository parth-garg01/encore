// FIXTURE: development/test only, never qualifying.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OrderInput } from "@encore/contracts";
import type { ModelProvider } from "@future-agi/omega-core";
import { startRun } from "../src/index.ts";
import { withTwinOrder } from "../src/seed.ts";
import { H2_SINGLE, makeHarness, scriptedScout } from "./helpers/harness.ts";

vi.setConfig({ testTimeout: 30_000 });

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "encore-replay-unit-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const NO_TWIN = { ...H2_SINGLE, includeTwinOrder: false };

/** Two accepted orders that only their order ID tells apart. */
function hasTwins(inputs: readonly OrderInput[]): boolean {
  const keys = inputs.filter((o) => o.paymentToken === "tok_ok").map((o) => `${o.customerId} ${o.amountPaise} ${o.currency}`);
  return new Set(keys).size < keys.length;
}

/** A Scout whose answers move through three hooks, so that a run has three findings. */
function threeHookScout(): ModelProvider {
  let n = 0;
  return {
    id: "scripted-fixture",
    supports: ["text"],
    async generate(request) {
      if (request.agent?.id !== "scout") throw new Error("scripted fixture answers only the scout");
      const hook = ["H1", "H2", "H3"][n++ % 3];
      return { content: JSON.stringify({ ...NO_TWIN, hook }) };
    },
  };
}

describe("replay_candidate", () => {
  it("replays the original, new inputs and earlier problem cases, all with a twin order", async () => {
    const h = makeHarness({ gate: "passed", scripted: threeHookScout() });
    const runCase = vi.spyOn(h.lab, "runCase");
    const r = await startRun({ profile: "smoke", seed: 42, deps: h.deps, runsRoot: root, env: {} });
    const { store } = r;
    const calls = runCase.mock.calls.map(([input]) => input);
    const findings = store.findings.list();
    expect(findings).toHaveLength(3);

    // The baseline cases and their datasets have no twin; every replay and control of a candidate has one.
    for (const c of store.cases.list()) expect(hasTwins(c.inputs), c.caseId).toBe(false);
    for (const call of calls) expect(hasTwins(call.caseRecord.inputs)).toBe(call.caseRecord.revision === "candidate");

    let mostEarlier = 0;
    for (const cand of store.candidates.list()) {
      expect(cand.state).toBe("ready_for_review");
      const own = calls.filter((x) => x.caseRecord.candidateId === cand.candidateId);
      expect(own.every((x) => x.caseRecord.sourceSha === cand.candidateSha)).toBe(true);
      const under = (label: string) =>
        own.filter((x) => x.artifactDir === join(r.runDir, "repairs", cand.candidateId, "replay", "1", label));
      const idsOf = (label: string) => under(label)[0]?.caseRecord.inputs.map((o) => o.orderId) ?? [];
      expect(under("original").map((x) => x.kind)).toEqual(["replay", "control"]);
      expect(under("new-inputs").map((x) => x.kind)).toEqual(["replay", "control"]);
      expect(idsOf("new-inputs").filter((id) => idsOf("original").includes(id))).toEqual([]);

      const finding = findings.find((f) => f.findingId === cand.findingId);
      const others = findings.filter((f) => f !== finding).flatMap((f) => f.reproductionCaseIds);
      const earlier = cand.verification.map((v) => v.caseId).filter((id) => !finding?.reproductionCaseIds.includes(id));
      expect(earlier.length).toBeLessThanOrEqual(2);
      expect(earlier).toEqual([...earlier].sort());
      for (const id of earlier) {
        expect(others).toContain(id);
        expect(under(`earlier-${id}`).map((x) => x.kind)).toEqual(["replay", "control"]);
      }
      mostEarlier = Math.max(mostEarlier, earlier.length);

      expect(cand.verification).toHaveLength(2 + earlier.length);
      expect(cand.verification.every((v) => v.attempt === 1 && v.verdict === "pass")).toBe(true);
    }
    // The candidate of the last finding to open replays both of the others.
    expect(mostEarlier).toBe(2);
    const observed = store.observations.list().filter((o) => o.revision === "candidate");
    const shas = new Set(store.candidates.list().map((x) => x.candidateSha));
    expect(observed.every((o) => shas.has(o.sourceSha))).toBe(true);
  });

  it("never verifies a candidate that drops the second of two equal orders", async () => {
    const h = makeHarness({ gate: "passed", scripted: scriptedScout(NO_TWIN) });
    const run = h.lab.runCase.bind(h.lab);
    vi.spyOn(h.lab, "runCase").mockImplementation(async (input) => {
      const obs = await run(input);
      const dropped = input.kind === "replay" && input.caseRecord.revision === "candidate" && hasTwins(input.caseRecord.inputs);
      return dropped ? { ...obs, verdict: "fail", verdictReason: "FIXTURE: the second order was dropped" } : obs;
    });
    const r = await startRun({ profile: "smoke", seed: 42, deps: h.deps, runsRoot: root, env: {}, limits: { maxCases: 1 } });

    const cand = r.store.candidates.list()[0];
    expect(cand?.state).toBe("needs_human");
    expect(cand?.transitions.map((t) => t.to)).not.toContain("quality_pending");
    expect(cand?.transitions.at(-1)?.reason).toContain("the second order was dropped");
    // Attempt 1 is kept when attempt 2 is added.
    expect(cand?.verification.map((v) => `${v.attempt} ${v.verdict}`)).toEqual(["1 fail", "1 fail", "2 fail", "2 fail"]);
    const finished = r.store.events.after(0, 100_000).filter((e) => e.action === "replay.finished");
    expect(finished.map((e) => e.detail["attempt"])).toEqual([1, 2]);
    expect(finished[0]?.detail).toMatchObject({ original: "replay=fail control=pass", "new-inputs": "replay=fail control=pass" });
  });
});

describe("withTwinOrder", () => {
  const order: OrderInput = {
    orderId: "A",
    customerId: "cust_001",
    amountPaise: 50000,
    currency: "INR",
    paymentToken: "tok_ok",
    recipient: "cust_001@example.test",
  };

  it("adds an accepted order under an unused ID, once", () => {
    const taken: OrderInput = { ...order, orderId: "B", customerId: "cust_002" };
    const twinned = withTwinOrder([order, taken]);
    expect(twinned).toEqual([order, taken, { ...order, orderId: "B2" }]);
    expect(withTwinOrder(twinned)).toEqual(twinned);
  });

  it("does not count a declined order as the twin", () => {
    const declined: OrderInput = { ...order, orderId: "D", paymentToken: "tok_decline" };
    expect(withTwinOrder([order, declined])).toEqual([order, declined, { ...order, orderId: "B" }]);
  });
});
