import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { CheckpointCorruptError, CheckpointMismatchError, StaleWriterError } from "../src/index.ts";
import type { RunStore } from "../src/index.ts";
import { makeRun, Sandbox } from "./fixtures.ts";

const sb = new Sandbox();
afterEach(() => sb.cleanup());

const FP = "fp-1";

function save(store: RunStore, n: number, key = "wf"): { generation: number } {
  return store.checkpoints.save({ workflowKey: key, workflowFingerprint: FP, step: `step-${n}`, checkpoint: { n } });
}

const files = (dir: string): string[] => readdirSync(join(dir, "checkpoints")).sort();

function corrupt(dir: string, generation: number, opts: { file: boolean; db: boolean }): void {
  if (opts.file) writeFileSync(join(dir, "checkpoints", `gen-${generation}.json`), "{ not json");
  if (opts.db) {
    const raw = new DatabaseSync(join(dir, "state.sqlite"));
    raw.prepare("UPDATE checkpoints SET json=? WHERE generation=?").run("garbage", generation);
    raw.close();
  }
}

describe("checkpoints", () => {
  it("keeps only the two newest generations per key and loads the newest", () => {
    const dir = sb.dir();
    const store = sb.openLeased(dir);
    store.runs.create(makeRun());
    expect([1, 2, 3].map((n) => save(store, n).generation)).toEqual([1, 2, 3]);

    expect(store.checkpoints.list().map((c) => c.generation)).toEqual([2, 3]);
    expect(files(dir)).toEqual(["gen-2.json", "gen-3.json"]);
    expect(existsSync(join(dir, "checkpoints", "gen-1.json"))).toBe(false);
    expect(store.checkpoints.list()[1]).toMatchObject({ step: "step-3", workflowKey: "wf" });

    expect(store.checkpoints.loadLatest("wf", FP)).toEqual({ checkpoint: { n: 3 }, generation: 3, fellBack: false });
    expect(store.checkpoints.loadLatest("other", FP)).toBeNull();

    // other keys are trimmed independently
    save(store, 4, "other");
    expect(store.checkpoints.list().map((c) => c.generation)).toEqual([2, 3, 4]);
  });

  it("falls back to the previous generation when the newest is corrupt in file and DB", () => {
    const dir = sb.dir();
    const store = sb.openLeased(dir);
    store.runs.create(makeRun());
    for (const n of [1, 2, 3]) save(store, n);

    // DB copy alone corrupt: the file copy still verifies
    corrupt(dir, 3, { file: false, db: true });
    expect(store.checkpoints.loadLatest("wf", FP)).toEqual({ checkpoint: { n: 3 }, generation: 3, fellBack: false });

    corrupt(dir, 3, { file: true, db: true });
    expect(store.checkpoints.loadLatest("wf", FP)).toEqual({ checkpoint: { n: 2 }, generation: 2, fellBack: true });
  });

  it("throws CheckpointCorruptError when every generation is corrupt", () => {
    const dir = sb.dir();
    const store = sb.openLeased(dir);
    store.runs.create(makeRun());
    for (const n of [1, 2, 3]) save(store, n);
    corrupt(dir, 2, { file: true, db: true });
    corrupt(dir, 3, { file: true, db: true });
    expect(() => store.checkpoints.loadLatest("wf", FP)).toThrow(CheckpointCorruptError);
  });

  it("detects a digest that no longer matches the content", () => {
    const dir = sb.dir();
    const store = sb.openLeased(dir);
    store.runs.create(makeRun());
    save(store, 1);
    const raw = new DatabaseSync(join(dir, "state.sqlite"));
    const row = raw.prepare("SELECT json FROM checkpoints WHERE generation=1").get() as { json: string };
    const tampered = row.json.replace('"n":1', '"n":2');
    expect(tampered).not.toBe(row.json);
    raw.prepare("UPDATE checkpoints SET json=? WHERE generation=1").run(tampered);
    raw.close();
    writeFileSync(join(dir, "checkpoints", "gen-1.json"), tampered);
    expect(() => store.checkpoints.loadLatest("wf", FP)).toThrow(CheckpointCorruptError);
  });

  it("refuses a checkpoint written by a different workflow definition", () => {
    const store = sb.openLeased(sb.dir());
    store.runs.create(makeRun());
    save(store, 1);
    expect(() => store.checkpoints.loadLatest("wf", "fp-other")).toThrow(CheckpointMismatchError);
  });

  it("survives reopening and is rejected for a stale writer before any file is written", () => {
    const dir = sb.dir();
    let now = 1_000;
    const a = sb.open(dir, { clock: () => now });
    a.lease.acquire({ owner: "a", ttlMs: 100 });
    a.runs.create(makeRun());
    save(a, 1);

    now += 500;
    const b = sb.open(dir, { clock: () => now });
    b.lease.acquire({ owner: "b" });
    expect(b.checkpoints.loadLatest("wf", FP)?.checkpoint).toEqual({ n: 1 });
    expect(() => save(a, 2)).toThrow(StaleWriterError);
    expect(files(dir)).toEqual(["gen-1.json"]);
  });

  it("beforeCommit runs between the file write and the DB commit; a failed commit removes the file", () => {
    const dir = sb.dir();
    let now = 1_000;
    const store = sb.open(dir, { clock: () => now });
    store.lease.acquire({ owner: "a", ttlMs: 100 });
    store.runs.create(makeRun());

    let seenFiles: string[] = [];
    let seenRows = -1;
    store.checkpoints.save({
      workflowKey: "wf",
      workflowFingerprint: FP,
      step: "s",
      checkpoint: { n: 1 },
      beforeCommit: () => {
        seenFiles = files(dir);
        seenRows = store.checkpoints.list().length;
      },
    });
    expect(seenFiles).toEqual(["gen-1.json"]);
    expect(seenRows).toBe(0);
    expect(store.checkpoints.list()).toHaveLength(1);

    // another process takes the lease inside the window: the commit is rejected and the file removed
    const thief = sb.open(dir, { clock: () => now });
    expect(() =>
      store.checkpoints.save({
        workflowKey: "wf",
        workflowFingerprint: FP,
        step: "s2",
        checkpoint: { n: 2 },
        beforeCommit: () => {
          now += 500;
          thief.lease.acquire({ owner: "thief" });
        },
      }),
    ).toThrow(StaleWriterError);
    expect(files(dir)).toEqual(["gen-1.json"]);
    expect(thief.checkpoints.list().map((c) => c.generation)).toEqual([1]);
  });
});
