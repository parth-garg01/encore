// T02, T03 and repeatability against real Postgres, Redis, provider and worker processes.
// The baseline outcomes asserted here are what the uncorrected example really does; nothing is hardcoded in the lab.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sha256 } from "@encore/contracts";
import type { Hook, Observation } from "@encore/contracts";
import { createCheckoutLab, resolveManifest } from "@encore/lab";
import {
  ORDER_A,
  ORDER_B,
  PORT_BASE,
  REPO_ROOT,
  TARGET_DIR,
  artifactDirFor,
  leakedProcesses,
  makeCase,
  newRunId,
} from "./helpers/lab-fixture.ts";

const labRoot = join(REPO_ROOT, ".encore", "test-lab", `hooks-${process.pid}`);
const lab = createCheckoutLab({ repoRoot: REPO_ROOT, labRoot, portBase: PORT_BASE });
const runId = newRunId();

beforeAll(async () => {
  await lab.up({ runId, manifest: await resolveManifest(join(TARGET_DIR, "encore.manifest.json")) });
});

afterAll(async () => {
  await lab.down({ runId });
  expect(leakedProcesses(runId)).toEqual([]);
  rmSync(labRoot, { recursive: true, force: true });
});

const count = (obs: Observation, id: string) => {
  const c = obs.counts.find((x) => x.orderId === id)!;
  return [c.successfulCharges, c.orders, c.receipts];
};

async function exercise(name: string, hook: Hook | null, kind: "exercise" | "control" = "exercise", inputs = [ORDER_A, ORDER_B]) {
  const rec = makeCase({ runId, name, hook, inputs });
  const artifactDir = artifactDirFor(runId, rec.caseId);
  const obs = await lab.runCase({ runId, caseRecord: rec, kind, sourceDir: TARGET_DIR, artifactDir });
  return { rec, obs, artifactDir };
}

function assertArtifacts(obs: Observation, artifactDir: string) {
  expect(existsSync(join(artifactDir, `observation-${obs.kind}-${obs.attempt}.json`))).toBe(true);
  expect(existsSync(join(artifactDir, "replay.txt"))).toBe(true);
  const keys = Object.keys(obs.artifactHashes);
  for (const needed of ["rows.json", "events.jsonl", "dataset.json", "provider-ledger.sqlite"]) {
    expect(keys.some((k) => k.endsWith(needed))).toBe(true);
  }
  expect(keys.some((k) => k.startsWith("logs/") && k.includes("worker"))).toBe(true);
  for (const [rel, digest] of Object.entries(obs.artifactHashes)) {
    if (rel.endsWith(".sqlite")) continue; // WAL checkpoints may rewrite the main file after hashing
    expect(sha256(readFileSync(join(artifactDir, rel))), rel).toBe(digest);
  }
}

describe("T02 single order without interruption", () => {
  it("one charge, one order and one receipt, correctly linked", async () => {
    const { obs, artifactDir } = await exercise("t02", null, "control", [ORDER_A]);
    expect(obs.verdict, obs.verdictReason).toBe("pass");
    expect(count(obs, "A")).toEqual([1, 1, 1]);
    const rows = JSON.parse(readFileSync(join(artifactDir, "rows.json"), "utf8")) as {
      charges: Array<{ id: string }>;
      orders: Array<{ chargeId: string }>;
      receipts: Array<{ recipient: string; chargeId: string }>;
    };
    expect(rows.orders[0]!.chargeId).toBe(rows.charges[0]!.id);
    expect(rows.receipts[0]!.chargeId).toBe(rows.charges[0]!.id);
    expect(rows.receipts[0]!.recipient).toBe(ORDER_A.recipient);
    expect(obs.finalJobStates.map((j) => j.state)).toEqual(["completed"]);
    assertArtifacts(obs, artifactDir);
  });
});

describe("T03 every hook is reached, the worker is stopped and the baseline outcome is recorded", () => {
  const seen: Record<string, number[]> = {};
  afterAll(() => console.log("baseline outcomes per hook (order A successfulCharges/orders/receipts):", JSON.stringify(seen)));

  it("H0 before charge: the retried job finishes normally", async () => {
    const { obs, artifactDir } = await exercise("t03_h0", "H0");
    seen.H0 = count(obs, "A");
    expect(obs.hookReached).toBe(true);
    expect(obs.barrierEvents[0]?.exitObserved).toBe(true);
    expect(obs.verdict, obs.verdictReason).toBe("pass");
    expect(count(obs, "A")).toEqual([1, 1, 1]);
    expect(count(obs, "B")).toEqual([1, 1, 1]);
    assertArtifacts(obs, artifactDir);
  });

  for (const hook of ["H1", "H2", "H3", "H4"] as const) {
    it(`${hook}: detects the expected baseline duplicate effects`, async () => {
      const { obs, artifactDir } = await exercise(`t03_${hook.toLowerCase()}`, hook);
      seen[hook] = count(obs, "A");
      expect(obs.hookReached).toBe(true);
      expect(obs.barrierEvents).toHaveLength(1);
      expect(obs.barrierEvents[0]?.exitObserved).toBe(true);
      const pids = obs.workerIdentity.split("pids=")[1]!.split(",");
      expect(new Set(pids).size).toBe(2); // the restarted worker is a different process
      expect(obs.verdict, obs.verdictReason).toBe("fail");
      expect(Math.max(...count(obs, "A"))).toBeGreaterThan(1);
      expect(count(obs, "B")).toEqual([1, 1, 1]);
      expect(obs.finalJobStates.every((j) => j.state === "completed")).toBe(true);
      assertArtifacts(obs, artifactDir);
    });
  }
});

describe("repeatability", () => {
  it("two independent fresh datasets with the same seed and hook give the same counts", async () => {
    const one = await exercise("rep1", "H2");
    const two = await exercise("rep2", "H2");
    expect(one.obs.verdict).toBe("fail");
    expect(two.obs.counts).toEqual(one.obs.counts);
    expect(two.obs.persistedRowIds.charges).not.toEqual(one.obs.persistedRowIds.charges); // separate ledgers
  });
});
