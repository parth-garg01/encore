// D-032: with concurrent duplicate delivery, two jobs of one worker reach the barrier together. Real services.
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCheckoutLab, resolveManifest } from "@encore/lab";
import type { LabEvent } from "../src/events.ts";
import { PORT_BASE, REPO_ROOT, TARGET_DIR, artifactDirFor, leakedProcesses, makeCase, newRunId } from "./helpers/lab-fixture.ts";

const labRoot = join(REPO_ROOT, ".encore", "test-lab", `stale-${process.pid}`);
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

describe("two interruptions with concurrent duplicate delivery (D-032)", () => {
  it.each(["H0", "H1", "H2", "H3", "H4"] as const)("%s: each interruption stops a different worker that is at the hook", async (hook) => {
    const rec = makeCase({ runId, name: `stale_${hook}`, hook, deliveryPattern: "duplicate-concurrent", interruptions: 2 });
    const artifactDir = artifactDirFor(runId, rec.caseId);
    const obs = await lab.runCase({ runId, caseRecord: rec, kind: "exercise", sourceDir: TARGET_DIR, artifactDir });
    const events = readFileSync(join(artifactDir, "exec", "exercise-1", "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as LabEvent);
    const of = (action: string) => events.filter((e) => e.action === action);

    // The baseline does not deduplicate, so two deliveries of one order always give duplicate effects.
    expect(obs.verdict, obs.verdictReason).toBe("fail");
    expect(of("infra.error")).toEqual([]);
    expect(obs.barrierEvents).toHaveLength(2);
    expect(obs.barrierEvents.every((b) => b.hook === hook && b.exitObserved)).toBe(true);
    expect(new Set(obs.barrierEvents.map((b) => b.workerPid)).size).toBe(2);
    expect(obs.workerIdentity.split("pids=")[1]?.split(",")).toHaveLength(3);

    // H1 is reported by the provider. The worker that caused it passed H0 for the same order before it was stopped.
    for (const killed of of("worker.killed")) {
      const reached = of("hook.passed").filter(
        (e) =>
          e.seq < killed.seq &&
          e.detail.pid === killed.detail.pid &&
          e.detail.hook === (hook === "H1" ? "H0" : hook) &&
          e.detail.orderId === "A",
      );
      expect(reached.length, `worker ${String(killed.detail.pid)} was stopped before it reached ${hook}`).toBeGreaterThan(0);
    }
    // Every hold is a real interruption or a recorded stale one.
    const stale = of("barrier.stale").length;
    console.log(`${hook}: ${stale} stale hold(s)`);
    expect(of("hook.passed").filter((e) => e.detail.held)).toHaveLength(2 + stale);
  });
});
