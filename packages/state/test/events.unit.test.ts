import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EventRecord } from "@encore/contracts";
import { listRunDirs, writeFileAtomic } from "../src/index.ts";
import { makeRun, RUN_ID, Sandbox } from "./fixtures.ts";

const sb = new Sandbox();
afterEach(() => sb.cleanup());

const lines = (dir: string): string[] => readFileSync(join(dir, "events.jsonl"), "utf8").split("\n").filter(Boolean);

function seed(dir: string, count: number) {
  const store = sb.openLeased(dir);
  store.runs.create(makeRun());
  for (let i = 0; i < count; i++) {
    store.events.append({ actor: "controller", action: "step.done", status: "ok", correlationId: `c${i}`, detail: { i } });
  }
  return store;
}

describe("events", () => {
  it("assigns monotonic seq, sanitizes detail and mirrors the DB into events.jsonl", () => {
    const dir = sb.dir();
    const store = sb.openLeased(dir);
    expect(() => store.events.append({ actor: "controller", action: "x.y", status: "info", correlationId: "c" })).toThrow(/run record/);
    store.runs.create(makeRun());

    const e1 = store.events.append({
      actor: "controller",
      action: "run.started",
      status: "started",
      correlationId: "c1",
      detail: {
        note: "Authorization: Bearer abcdefghijklmnop1234",
        "bad key!": "dropped",
        n: 3,
        ok: true,
        nested: { a: 1 },
        long: "x".repeat(5000),
      },
      at: "2026-12-21T00:00:05.000Z",
    });
    const e2 = store.events.append({ actor: "lab", action: "case.finished", status: "ok", correlationId: "c2", caseId: "case_0001abcd" });
    expect([e1.seq, e2.seq]).toEqual([1, 2]);
    expect(e1.runId).toBe(RUN_ID);
    expect(e1.elapsedMs).toBe(5000);
    expect(e1.detail["note"]).not.toContain("abcdefghijklmnop1234");
    expect(e1.detail).not.toHaveProperty("bad key!");
    expect(e1.detail["n"]).toBe(3);
    expect(e1.detail["nested"]).toBe('{"a":1}');
    expect(String(e1.detail["long"]).length).toBeLessThanOrEqual(2000);
    expect(e2.caseId).toBe("case_0001abcd");

    expect(store.events.lastSeq()).toBe(2);
    expect(store.events.after(0).map((e) => e.seq)).toEqual([1, 2]);
    expect(store.events.after(1).map((e) => e.seq)).toEqual([2]);
    expect(store.events.after(0, 1)).toHaveLength(1);
    expect(lines(dir).map((l) => EventRecord.parse(JSON.parse(l)))).toEqual(store.events.after(0));
  });

  it("rebuilds events.jsonl after a torn last line", () => {
    const dir = sb.dir();
    const store = seed(dir, 3);
    const expected = store.events.after(0);
    store.close();

    const path = join(dir, "events.jsonl");
    const text = readFileSync(path, "utf8");
    writeFileSync(path, text.slice(0, text.length - 15));
    expect(() => JSON.parse(lines(dir).at(-1) ?? "")).toThrow();

    const reopened = sb.open(dir);
    expect(lines(dir).map((l) => JSON.parse(l))).toEqual(expected);
    expect(readFileSync(path, "utf8").endsWith("\n")).toBe(true);
    reopened.lease.acquire({ owner: "owner-a" });
    reopened.events.append({ actor: "controller", action: "step.done", status: "ok", correlationId: "c9" });
    expect(lines(dir)).toHaveLength(4);
  });

  it("appends missing rows when the file is behind, and rebuilds a missing or diverged file", () => {
    const dir = sb.dir();
    const store = seed(dir, 3);
    const expected = store.events.after(0);
    store.close();

    const path = join(dir, "events.jsonl");
    const all = lines(dir);
    writeFileSync(path, `${all.slice(0, 2).join("\n")}\n`);
    sb.open(dir).close();
    expect(lines(dir).map((l) => JSON.parse(l))).toEqual(expected);

    // missing file
    writeFileSync(path, "");
    sb.open(dir).close();
    expect(lines(dir)).toHaveLength(3);

    // a line that no longer matches its row
    writeFileSync(path, `${all[0]}\n${all[1]?.replace('"ok"', '"failed"')}\n${all[2]}\n`);
    sb.open(dir).close();
    expect(lines(dir)).toEqual(all);

    // extra garbage line
    appendFileSync(path, '{"seq":99}\n');
    const reopened = sb.open(dir);
    expect(lines(dir)).toEqual(all);
    reopened.events.rebuildJsonl();
    expect(lines(dir)).toEqual(all);
  });

  it("catches the file up after a crash between commit and append", () => {
    const dir = sb.dir();
    const store = seed(dir, 2);
    const path = join(dir, "events.jsonl");
    const all = lines(dir);
    // simulate: the second event committed but its line never reached the file
    writeFileSync(path, `${all[0]}\n`);
    store.close();
    const reopened = sb.openLeased(dir);
    expect(lines(dir)).toEqual(all);
    reopened.events.append({ actor: "controller", action: "step.done", status: "ok", correlationId: "c3" });
    expect(lines(dir)).toHaveLength(3);
    expect(lines(dir).map((l) => (JSON.parse(l) as { seq: number }).seq)).toEqual([1, 2, 3]);
  });
});

describe("fs helpers", () => {
  it("lists run directories that contain state.sqlite, ascending", () => {
    const root = sb.dir();
    for (const id of ["run_20261221T000002Z_bbbb", "run_20261221T000001Z_aaaa"]) sb.open(join(root, id)).close();
    sb.open(join(root, "not-a-run")).close();
    writeFileAtomic(join(root, "run_20261221T000003Z_cccc"), "file, not a dir");
    expect(listRunDirs(root).map((d) => d.split("/").at(-1))).toEqual(["run_20261221T000001Z_aaaa", "run_20261221T000002Z_bbbb"]);
    expect(listRunDirs(join(root, "missing"))).toEqual([]);
  });

  it("writes atomically", () => {
    const dir = sb.dir();
    const path = join(dir, "a.txt");
    writeFileAtomic(path, "one");
    writeFileAtomic(path, "two");
    expect(readFileSync(path, "utf8")).toBe("two");
  });
});
