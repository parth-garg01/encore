// T04–T12 lab cases against real Postgres, Redis, provider and worker processes.
// Baseline outcomes are observed, not hardcoded. Scratch copies under .encore/scratch are clearly-labelled test fixtures
// (fixture: true) used only to prove that the lab rejects a bad patch and reports a broken control; they never enter a run.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Hook, Observation, OrderInput } from "@encore/contracts";
import { createCheckoutLab, findPgBin, resolveManifest } from "@encore/lab";
import type { LabEvent, TestFaults } from "@encore/lab";
import {
  ORDER_A,
  ORDER_B,
  ORDER_D,
  PORT_BASE,
  REPO_ROOT,
  TARGET_DIR,
  artifactDirFor,
  hex,
  leakedProcesses,
  makeCase,
  newRunId,
} from "./helpers/lab-fixture.ts";

const scratchRoot = join(REPO_ROOT, ".encore", "scratch", `cases-${process.pid}`);
const labRoot = join(REPO_ROOT, ".encore", "test-lab", `cases-${process.pid}`);
const runId = newRunId();
let faultHandler: TestFaults["onEvent"] | undefined;
const lab = createCheckoutLab({
  repoRoot: REPO_ROOT,
  labRoot,
  portBase: PORT_BASE,
  faults: { onEvent: (e, ctx) => faultHandler?.(e, ctx) },
});

beforeAll(async () => {
  await lab.up({ runId, manifest: await resolveManifest(join(TARGET_DIR, "encore.manifest.json")) });
});

afterAll(async () => {
  await lab.down({ runId });
  expect(leakedProcesses(runId)).toEqual([]);
  rmSync(labRoot, { recursive: true, force: true });
  rmSync(scratchRoot, { recursive: true, force: true });
});

const counts = (obs: Observation, id: string) => {
  const c = obs.counts.find((x) => x.orderId === id);
  if (!c) throw new Error(`no counts for ${id}`);
  return [c.successfulCharges, c.orders, c.receipts];
};

async function run(o: {
  name: string;
  hook: Hook | null;
  kind?: "control" | "exercise";
  inputs?: OrderInput[];
  deliveryPattern?: "single" | "duplicate-sequential" | "duplicate-concurrent";
  interruptions?: number;
  sourceDir?: string;
  useLab?: typeof lab;
  useRunId?: string;
}) {
  const r = o.useRunId ?? runId;
  const rec = makeCase({
    runId: r,
    name: o.name,
    hook: o.hook,
    ...(o.inputs ? { inputs: o.inputs } : {}),
    ...(o.deliveryPattern ? { deliveryPattern: o.deliveryPattern } : {}),
    ...(o.interruptions !== undefined ? { interruptions: o.interruptions } : {}),
  });
  const artifactDir = artifactDirFor(r, rec.caseId);
  const obs = await (o.useLab ?? lab).runCase({
    runId: r,
    caseRecord: rec,
    kind: o.kind ?? "exercise",
    sourceDir: o.sourceDir ?? TARGET_DIR,
    artifactDir,
  });
  return { rec, obs, artifactDir };
}

/** fixture: true — a scratch copy of the target with one file rewritten. */
function scratchTarget(name: string, file: string, edit: (src: string) => string): string {
  const dir = join(scratchRoot, `${name}-${hex()}`);
  cpSync(TARGET_DIR, dir, { recursive: true });
  const path = join(dir, file);
  const before = readFileSync(path, "utf8");
  const after = edit(before);
  if (after === before) throw new Error(`fixture edit for ${name} changed nothing`);
  writeFileSync(path, `// fixture: true (lab test only)\n${after}`);
  return dir;
}

describe("T04 provider commits but the response is lost (H1)", () => {
  it("detects the expected baseline second charge after the lost response", async () => {
    const { obs, artifactDir } = await run({ name: "t04", hook: "H1" });
    expect(obs.hookReached).toBe(true);
    expect(obs.verdict, obs.verdictReason).toBe("fail");
    expect(counts(obs, "A")[0]).toBe(2);
    const events = readFileSync(join(artifactDir, "exec", "exercise-1", "events.jsonl"), "utf8");
    expect(events).toContain('"hook":"H1"');
    expect(events).toContain("worker.killed");
  });
});

describe("T05 the same order delivered repeatedly", () => {
  for (const pattern of ["duplicate-sequential", "duplicate-concurrent"] as const) {
    it(`${pattern}: two queue messages for one logical order are observed and the baseline duplicate effects detected`, async () => {
      const { obs } = await run({
        name: `t05_${pattern.replace("duplicate-", "")}`,
        hook: null,
        inputs: [ORDER_A],
        deliveryPattern: pattern,
      });
      const a = obs.counts.find((c) => c.orderId === "A")!;
      expect(obs.finalJobStates.filter((j) => j.orderId === "A")).toHaveLength(2);
      expect(obs.finalJobStates.every((j) => j.state === "completed")).toBe(true);
      expect(a.attempts).toBeGreaterThanOrEqual(2);
      // Baseline has no idempotency: the second message multiplies the effects, which the lab must flag.
      expect(obs.verdict, obs.verdictReason).toBe("fail");
      expect(a.successfulCharges).toBeGreaterThan(1);
    });
  }
});

describe("the no-fault control of a faulted case", () => {
  it("injects neither the hook nor the duplicate delivery", async () => {
    const { obs, artifactDir } = await run({
      name: "control_dup",
      hook: "H2",
      kind: "control",
      inputs: [ORDER_A],
      deliveryPattern: "duplicate-sequential",
    });
    expect(obs.verdict, obs.verdictReason).toBe("pass");
    expect(counts(obs, "A")).toEqual([1, 1, 1]);
    expect(obs.hookReached).toBeNull();
    expect(obs.finalJobStates.filter((j) => j.orderId === "A")).toHaveLength(1);
    const dataset = JSON.parse(readFileSync(join(artifactDir, "exec", "control-1", "dataset.json"), "utf8")) as Record<string, unknown>;
    expect(dataset).toMatchObject({ deliveryPattern: "single", casePattern: "duplicate-sequential" });
  });
});

describe("T06 two matching orders with different IDs", () => {
  it("both purchases complete under the no-fault control", async () => {
    const { obs } = await run({ name: "t06", hook: null, kind: "control" });
    expect(obs.verdict, obs.verdictReason).toBe("pass");
    expect(counts(obs, "A")).toEqual([1, 1, 1]);
    expect(counts(obs, "B")).toEqual([1, 1, 1]);
  });

  it("a customer-and-amount deduplication patch is rejected because order B is lost", async () => {
    const dir = scratchTarget("dedup", "src/worker.ts", (src) =>
      src.replace(
        "    const charge = await chargeCard({",
        `    const same = await pool.query("SELECT 1 FROM orders WHERE customer_id = $1 AND amount_paise = $2", [input.customerId, input.amountPaise]);
    if ((same.rowCount ?? 0) > 0) {
      await finishAttempt(pool, attemptId, "completed");
      return { status: "declined", chargeId: "" };
    }
    const charge = await chargeCard({`,
      ),
    );
    const { obs } = await run({ name: "t06_dedup", hook: null, kind: "control", sourceDir: dir });
    expect(obs.verdict, obs.verdictReason).toBe("fail");
    expect(counts(obs, "A")).toEqual([1, 1, 1]);
    expect(counts(obs, "B")).toEqual([0, 0, 0]);
  });
});

describe("T07 same ID with a conflicting amount", () => {
  it("is rejected explicitly and the original input stays unchanged", async () => {
    const conflicting: OrderInput = { ...ORDER_A, amountPaise: 70000 };
    const { obs, artifactDir } = await run({ name: "t07", hook: null, kind: "control", inputs: [ORDER_A, conflicting] });
    expect(obs.verdict, obs.verdictReason).toBe("pass");
    const r = obs.invariants.find((i) => i.invariant === "conflicting-reuse-rejected");
    expect(r?.ok).toBe(true);
    const rows = JSON.parse(readFileSync(join(artifactDir, "rows.json"), "utf8")) as {
      storedInputs: Array<{ amountPaise: number }>;
      submissions: Array<{ status: string; httpStatus: number }>;
    };
    expect(rows.storedInputs).toHaveLength(1);
    expect(rows.storedInputs[0]!.amountPaise).toBe(50000);
    expect(rows.submissions.map((s) => [s.status, s.httpStatus])).toEqual([
      ["accepted", 202],
      ["conflict", 409],
    ]);
    expect(counts(obs, "A")).toEqual([1, 1, 1]);
  });
});

describe("T08 declined payment and invalid input", () => {
  it("a declined order has no successful charge, order or receipt; invalid input is rejected and not persisted", async () => {
    let apiPort: number | null = null;
    const invalid: Array<{ status: number; body: string }> = [];
    faultHandler = async (e: LabEvent) => {
      if (e.action === "process.started" && e.detail.role === "api") apiPort = Number(e.detail.port);
      if (e.action === "order.submitted" && invalid.length === 0 && apiPort !== null) {
        for (const amountPaise of [0, -500, 12.5]) {
          const res = await fetch(`http://127.0.0.1:${apiPort}/orders`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ...ORDER_B, orderId: "X", amountPaise }),
          });
          invalid.push({ status: res.status, body: await res.text() });
        }
      }
    };
    try {
      const { obs, artifactDir } = await run({ name: "t08", hook: null, kind: "control", inputs: [ORDER_A, ORDER_D] });
      expect(obs.verdict, obs.verdictReason).toBe("pass");
      expect(counts(obs, "D")).toEqual([0, 0, 0]);
      expect(obs.counts.find((c) => c.orderId === "D")!.charges).toBe(1); // one declined charge attempt in the ledger
      expect(obs.invariants.find((i) => i.invariant === "declined-has-no-effects")?.ok).toBe(true);
      expect(invalid.map((i) => i.status)).toEqual([400, 400, 400]);
      const rows = JSON.parse(readFileSync(join(artifactDir, "rows.json"), "utf8")) as { storedInputs: Array<{ orderId: string }> };
      expect(rows.storedInputs.map((r) => r.orderId).sort()).toEqual(["A", "D"]);
    } finally {
      faultHandler = undefined;
    }
  });
});

describe("T09 worker stops twice on the same order", () => {
  it("two interruptions recover within the bounded stall limit and the baseline duplicates are counted", async () => {
    const { obs } = await run({ name: "t09_twice", hook: "H2", interruptions: 2 });
    expect(obs.barrierEvents).toHaveLength(2);
    expect(obs.barrierEvents.every((b) => b.exitObserved)).toBe(true);
    expect(obs.verdict, obs.verdictReason).toBe("fail");
    expect(counts(obs, "A")[0]).toBe(3);
    expect(counts(obs, "B")).toEqual([1, 1, 1]);
    expect(obs.finalJobStates.every((j) => j.state === "completed")).toBe(true);
  });

  it("three interruptions exceed maxStalledCount: the job ends failed (no infinite retries) and the verdict is honest", async () => {
    const { obs } = await run({ name: "t09_thrice", hook: "H2", interruptions: 3 });
    expect(obs.barrierEvents).toHaveLength(3);
    const a = obs.finalJobStates.find((j) => j.orderId === "A")!;
    expect(["stalled", "failed"]).toContain(a.state);
    expect(obs.verdict, obs.verdictReason).toBe("fail");
    expect(counts(obs, "A")[1]).toBe(0); // the order was never written
  });
});

describe("T10 queue or database temporarily unavailable", () => {
  it("a short Redis pause is retried and the case still reaches the true verdict", async () => {
    let paused = false;
    faultHandler = async (e, ctx) => {
      if (e.action === "order.submitted" && !paused) {
        paused = true;
        const r = new Redis(ctx.redisUrl, { maxRetriesPerRequest: 1 });
        r.on("error", () => undefined);
        await r.call("CLIENT", "PAUSE", "1500", "ALL");
        r.disconnect();
      }
    };
    try {
      const { obs } = await run({ name: "t10_pause", hook: null, kind: "control" });
      expect(paused).toBe(true);
      expect(obs.verdict, obs.verdictReason).toBe("pass");
      expect(counts(obs, "A")).toEqual([1, 1, 1]);
    } finally {
      faultHandler = undefined;
    }
  });

  for (const target of ["redis", "postgres"] as const) {
    it(`${target} going away mid-case gives an inconclusive verdict with evidence preserved, never a pass`, async () => {
      const root = join(REPO_ROOT, ".encore", "test-lab", `outage-${target}-${process.pid}`);
      const outageRun = newRunId();
      let broken = false;
      const outageLab = createCheckoutLab({
        repoRoot: REPO_ROOT,
        labRoot: root,
        portBase: PORT_BASE + 4,
        // Always boot a private Postgres and Redis: never inherit the shared CI services.
        env: { ...process.env, ENCORE_CI_PG_URL: "", ENCORE_CI_REDIS_URL: "" },
        caseTimeoutMs: 15_000,
        faults: {
          onEvent: async (e, ctx) => {
            if (e.action !== "worker.restarted" || broken) return;
            // Fault injection must only target services this lab owns.
            const ownRedisPort = PORT_BASE + 4 + 1;
            if (target === "redis" && Number(new URL(ctx.redisUrl).port) !== ownRedisPort) {
              throw new Error(`refusing to stop a service the lab does not own: redis at ${ctx.redisUrl} is not on port ${ownRedisPort}`);
            }
            if (target === "postgres" && !existsSync(join(root, "pg"))) {
              throw new Error(`refusing to stop a service the lab does not own: no postgres cluster at ${join(root, "pg")}`);
            }
            broken = true;
            if (target === "redis") {
              const r = new Redis(ctx.redisUrl, { maxRetriesPerRequest: 1 });
              r.on("error", () => undefined);
              await r.call("SHUTDOWN", "NOSAVE").catch(() => undefined);
              r.disconnect();
            } else {
              const bin = await findPgBin();
              execFileSync(join(bin!, "pg_ctl"), ["-D", join(root, "pg"), "-m", "immediate", "-w", "stop"]);
            }
          },
        },
      });
      try {
        await outageLab.up({ runId: outageRun, manifest: await resolveManifest(join(TARGET_DIR, "encore.manifest.json")) });
        const { obs, artifactDir } = await run({ name: `t10_${target}`, hook: "H2", useLab: outageLab, useRunId: outageRun });
        expect(broken).toBe(true);
        expect(obs.verdict, obs.verdictReason).toBe("inconclusive");
        expect(existsSync(join(artifactDir, "exec", "exercise-1", "events.jsonl"))).toBe(true);
        expect(existsSync(join(artifactDir, "observation-exercise-1.json"))).toBe(true);
        expect(leakedProcesses(outageRun)).toEqual([]);
      } finally {
        await outageLab.down({ runId: outageRun }).catch(() => undefined);
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

describe("T11 two simultaneous cases with identical order IDs", () => {
  it("use separate ledgers and datasets and never see each other's events", async () => {
    const [one, two] = await Promise.all([run({ name: "t11_one", hook: "H2" }), run({ name: "t11_two", hook: "H2" })]);
    for (const x of [one, two]) {
      expect(x.obs.verdict, x.obs.verdictReason).toBe("fail");
      expect(counts(x.obs, "A")).toEqual([2, 1, 1]);
      expect(counts(x.obs, "B")).toEqual([1, 1, 1]);
      const lines = readFileSync(join(x.artifactDir, "exec", "exercise-1", "events.jsonl"), "utf8")
        .trim()
        .split("\n");
      const labIds = new Set(lines.map((l) => (JSON.parse(l) as LabEvent).labId));
      const caseIds = new Set(lines.map((l) => (JSON.parse(l) as LabEvent).caseId));
      expect(labIds.size).toBe(1);
      expect([...caseIds]).toEqual([x.rec.caseId]);
    }
    const shared = one.obs.persistedRowIds.charges.filter((id) => two.obs.persistedRowIds.charges.includes(id));
    expect(shared).toEqual([]);
    expect(one.obs.workerIdentity.split(" ")[0]).not.toBe(two.obs.workerIdentity.split(" ")[0]);
  });
});

describe("T12 unreached hook and broken control", () => {
  it("a hook that is never reached makes the case inconclusive", async () => {
    const { obs } = await run({ name: "t12_unreached", hook: "H2", inputs: [ORDER_D] });
    expect(obs.hookReached).toBe(false);
    expect(obs.verdict).toBe("inconclusive");
    expect(obs.verdictReason).toMatch(/never reached/);
  });

  it("a worker that cannot start blocks the control instead of producing a diagnosis", async () => {
    const dir = scratchTarget("broken", "src/worker.ts", (src) => `throw new Error("fixture: broken worker");\n${src}`);
    const { obs } = await run({ name: "t12_broken", hook: null, kind: "control", sourceDir: dir });
    expect(["blocked", "inconclusive"]).toContain(obs.verdict);
    expect(obs.verdictReason).toMatch(/worker/);
  });
});
