// Smoke: the intentionally uncorrected example MUST show the duplicate charge. Detecting it is the expected pass.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createCheckoutLab, resolveManifest } from "@encore/lab";
import { ORDER_A, PORT_BASE, REPO_ROOT, TARGET_DIR, artifactDirFor, leakedProcesses, makeCase, newRunId } from "./helpers/lab-fixture.ts";

const labRoot = join(REPO_ROOT, ".encore", "test-lab", `smoke-${process.pid}`);
const lab = createCheckoutLab({ repoRoot: REPO_ROOT, labRoot, portBase: PORT_BASE });
const runId = newRunId();

afterAll(async () => {
  await lab.down({ runId });
  expect(leakedProcesses(runId)).toEqual([]);
  rmSync(labRoot, { recursive: true, force: true });
});

describe("baseline checkout (expected defect)", () => {
  it("detects expected baseline duplicate charge at H2", async () => {
    const manifest = await resolveManifest(join(TARGET_DIR, "encore.manifest.json"));
    await lab.up({ runId, manifest });
    const rec = makeCase({ runId, name: "smoke_h2", hook: "H2" });
    const artifactDir = artifactDirFor(runId, rec.caseId);

    const control = await lab.runCase({ runId, caseRecord: rec, kind: "control", sourceDir: TARGET_DIR, artifactDir });
    expect(control.verdict, control.verdictReason).toBe("pass");
    for (const c of control.counts) expect([c.successfulCharges, c.orders, c.receipts]).toEqual([1, 1, 1]);

    const obs = await lab.runCase({ runId, caseRecord: rec, kind: "exercise", sourceDir: TARGET_DIR, artifactDir });
    console.log(`expected baseline defect detected: ${obs.verdictReason}`);
    expect(obs.verdict, obs.verdictReason).toBe("fail");
    expect(obs.hookReached).toBe(true);
    expect(obs.barrierEvents[0]?.exitObserved).toBe(true);
    const a = obs.counts.find((c) => c.orderId === ORDER_A.orderId)!;
    const b = obs.counts.find((c) => c.orderId === "B")!;
    expect(a.successfulCharges).toBe(2);
    expect(a.orders).toBe(1);
    expect(a.receipts).toBe(1);
    expect([b.successfulCharges, b.orders, b.receipts]).toEqual([1, 1, 1]);
    expect(obs.invariants.some((r) => r.invariant === "one-charge-per-order" && r.orderId === "A" && !r.ok)).toBe(true);
  });
});
