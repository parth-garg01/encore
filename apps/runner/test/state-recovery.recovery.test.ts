// FIXTURE: corrupted state, changed sources, two controllers and repeated delivery (T14, T15).
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TERMINAL_CASE_STATES } from "@encore/contracts";
import { StaleWriterError, openRunStore } from "@encore/state";
import { afterAll, describe, expect, it } from "vitest";
import { defaultManifestPath } from "../src/manifest.ts";
import { cli, environment, executions, readJson, readStore, startBlocked } from "./helpers/recovery.ts";
import type { BlockedRun } from "./helpers/recovery.ts";

const root = mkdtempSync(join(tmpdir(), "encore-state-"));
// A changed manifest must still have its sourceRoot inside the repository.
const manifestDir = mkdtempSync(join(import.meta.dirname, ".manifest-"));
const blocked: BlockedRun[] = [];
afterAll(async () => {
  for (const run of blocked) await run.kill();
  rmSync(root, { recursive: true, force: true });
  rmSync(manifestDir, { recursive: true, force: true });
});

async function start(name: string, args: string[] = []): Promise<BlockedRun> {
  const run = await startBlocked(join(root, name), "case-active", args);
  blocked.push(run);
  return run;
}

const resume = (name: string, runId: string) => cli(["resume", "--run", runId, "--json"], environment(join(root, name)));

/** The examine unit of the case that was active at the barrier, and its stored generations, newest first. */
function interruptedUnit(run: BlockedRun): { key: string; generations: number[] } {
  const key = `examine:${String(run.barrier["caseId"])}`;
  return readStore(run.runDir, (store) => {
    expect(store.workflows.get(key)?.status).toBe("running");
    const generations = store.checkpoints
      .list()
      .filter((c) => c.workflowKey === key)
      .map((c) => c.generation)
      .reverse();
    expect(generations).toHaveLength(2);
    return { key, generations };
  });
}

/** Damage both copies of a generation: the database row and the file. */
function corrupt(runDir: string, generation: number): void {
  const db = new DatabaseSync(join(runDir, "state.sqlite"));
  try {
    db.prepare("UPDATE checkpoints SET json=? WHERE generation=?").run('{"version":1,"torn', generation);
  } finally {
    db.close();
  }
  writeFileSync(join(runDir, "checkpoints", `gen-${generation}.json`), "not a checkpoint");
}

function expectFinished(runDir: string): void {
  readStore(runDir, (store) => {
    expect(store.runs.get()?.status).toBe("completed");
    const cases = store.cases.list();
    expect(cases).toHaveLength(4);
    for (const c of cases) {
      expect(TERMINAL_CASE_STATES, c.caseId).toContain(c.phase);
      const ran = executions(runDir, c.caseId);
      expect(new Set(ran).size, ran.join(" ")).toBe(ran.length);
    }
  });
}

/** What a refused resume must leave alone. */
function preserved(runDir: string): unknown {
  return readStore(runDir, (store) => ({
    run: store.runs.get(),
    cases: store.cases.list(),
    workflows: store.workflows.list(),
    counters: store.counters.get(),
    lastSeq: store.events.lastSeq(),
    checkpoints: store.checkpoints.list(),
    files: readdirSync(join(runDir, "checkpoints")).sort(),
  }));
}

describe("corrupted checkpoints (T14)", () => {
  it("falls back to the previous generation and the journal, and completes", async () => {
    const run = await start("fallback");
    await run.kill();
    const { key, generations } = interruptedUnit(run);
    const [newest, previous] = generations as [number, number];
    corrupt(run.runDir, newest);

    const out = await resume("fallback", run.runId);
    expect(out.code, out.stderr).toBe(0);
    expectFinished(run.runDir);
    readStore(run.runDir, (store) => {
      const fallbacks = store.events.after(0, 100_000).filter((e) => e.action === "checkpoint.fallback");
      expect(fallbacks.map((e) => [e.detail["workflowKey"], e.detail["generation"]])).toEqual([[key, previous]]);
    });
  });

  it("refuses with exit 5 and preserves the run when every generation is corrupt", async () => {
    const run = await start("corrupt");
    await run.kill();
    for (const generation of interruptedUnit(run).generations) corrupt(run.runDir, generation);
    const before = preserved(run.runDir);

    // Twice: a refusal must not turn into a success by being repeated.
    for (let i = 0; i < 2; i++) {
      const out = await resume("corrupt", run.runId);
      expect(out.code, out.stderr).toBe(5);
      expect(out.stderr).toContain("no valid checkpoint");
      expect(preserved(run.runDir)).toEqual(before);
    }
  });
});

describe("changed source or manifest (T14)", () => {
  it("refuses a manifest.json whose recorded source or digest was edited", async () => {
    const run = await start("edited");
    await run.kill();
    const path = join(run.runDir, "manifest.json");
    const original = readJson<Record<string, unknown>>(path);
    const before = preserved(run.runDir);

    for (const change of [{ sourceSha: "0".repeat(40) }, { manifestDigest: `sha256:${"0".repeat(64)}` }]) {
      writeFileSync(path, JSON.stringify({ ...original, ...change }));
      const out = await resume("edited", run.runId);
      expect(out.code, out.stderr).toBe(5);
      expect(preserved(run.runDir)).toEqual(before);
    }
  });

  it("refuses when the manifest it points at has another digest", async () => {
    mkdirSync(manifestDir, { recursive: true });
    const manifestPath = join(manifestDir, "encore.manifest.json");
    const manifest = readJson<{ limits: Record<string, number> }>(defaultManifestPath("checkout"));
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const run = await start("manifest", ["--manifest", manifestPath]);
    await run.kill();

    writeFileSync(manifestPath, JSON.stringify({ ...manifest, limits: { ...manifest.limits, maxAttemptsPerJob: 2 } }));
    const out = await resume("manifest", run.runId);
    expect(out.code, out.stderr).toBe(5);
    expect(out.stderr).toContain("source or manifest changed");
  });
});

describe("one controller at a time (T15)", () => {
  it("exits 4 while the holder is alive, takes over when it dies and rejects the old generation", async () => {
    const run = await start("lease");
    const before = readFileSync(join(run.runDir, "events.jsonl"), "utf8");
    const second = await resume("lease", run.runId);
    expect(second.code, second.stderr).toBe(4);
    expect(run.child.isRunning()).toBe(true);
    expect(readFileSync(join(run.runDir, "events.jsonl"), "utf8")).toBe(before);

    const pid = run.child.proc.pid as number;
    await run.kill();
    // A controller instance of an earlier generation: it held the lease for the now dead process.
    const stale = openRunStore(run.runDir);
    try {
      stale.lease.acquire({ owner: "controller:stale", pid });
      const out = await resume("lease", run.runId);
      expect(out.code, out.stderr).toBe(0);
      expect(stale.lease.current()?.generation).toBeGreaterThan(stale.generation ?? Infinity);
      const lastSeq = stale.events.lastSeq();
      expect(() => stale.counters.incr("resumes")).toThrow(StaleWriterError);
      expect(() => stale.events.append({ actor: "controller", action: "stale.write", status: "info", correlationId: run.runId })).toThrow(
        StaleWriterError,
      );
      expect(stale.events.lastSeq()).toBe(lastSeq);
      expect(stale.counters.get()["resumes"]).toBe(1);
    } finally {
      stale.close();
    }
    expectFinished(run.runDir);
  });
});

describe("repeated delivery", () => {
  it("does nothing when a completed run is resumed again", async () => {
    const run = await start("repeat");
    await run.kill();
    expect((await resume("repeat", run.runId)).code).toBe(0);
    expectFinished(run.runDir);
    const work = (): unknown =>
      readStore(run.runDir, (store) => ({
        status: store.runs.get()?.status,
        cases: store.cases.list(),
        journal: store.journal.list(),
        counters: store.counters.get(),
        lastSeq: store.events.lastSeq(),
        executions: store.cases.list().map((c) => executions(run.runDir, c.caseId)),
        report: readFileSync(join(run.runDir, "report.json"), "utf8"),
      }));
    const before = work();

    for (let i = 0; i < 2; i++) {
      const out = await resume("repeat", run.runId);
      expect(out.code, out.stderr).toBe(0);
      expect(out.stdout).toContain('"status":"completed"');
      expect(work()).toEqual(before);
    }
  });
});
