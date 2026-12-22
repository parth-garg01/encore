import { afterEach, describe, expect, it } from "vitest";
import { JournalConflictError } from "../src/index.ts";
import { makeRun, Sandbox } from "./fixtures.ts";

const sb = new Sandbox();
afterEach(() => sb.cleanup());

describe("journal", () => {
  it("begin/recordRef/complete/get walk an operation through its states", () => {
    const store = sb.openLeased(sb.dir());
    store.runs.create(makeRun());
    expect(store.journal.get("op_1")).toBeNull();

    const begun = store.journal.begin("op_1", { phase: "exercise", operation: "charge", intent: { orderId: "o1" } });
    expect(begun).toMatchObject({
      key: "op_1",
      status: "begun",
      beginCount: 1,
      intent: { orderId: "o1" },
      externalRef: null,
      result: null,
    });

    const ref = store.journal.recordRef("op_1", "ch_123");
    expect(ref).toMatchObject({ status: "ref", externalRef: "ch_123" });

    const done = store.journal.complete("op_1", { ok: true });
    expect(done).toMatchObject({ status: "completed", result: { ok: true }, externalRef: "ch_123" });
    expect(done.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(store.journal.get("op_1")).toEqual(done);
    expect(store.journal.list()).toHaveLength(1);
    expect(() => store.journal.recordRef("op_1", "ch_other")).toThrow(JournalConflictError);
    expect(() => store.journal.complete("never", 1)).toThrow(/never begun/);
  });

  it("begin on a completed key returns the completed entry with beginCount 2", () => {
    const store = sb.openLeased(sb.dir());
    store.runs.create(makeRun());
    store.journal.begin("op_1", { phase: "p", operation: "o" });
    store.journal.complete("op_1", { n: 1 });
    const again = store.journal.begin("op_1", { phase: "p", operation: "o" });
    expect(again.status).toBe("completed");
    expect(again.result).toEqual({ n: 1 });
    expect(again.beginCount).toBe(2);
  });

  it("complete twice with the same result is a no-op; a different result conflicts", () => {
    const store = sb.openLeased(sb.dir());
    store.runs.create(makeRun());
    store.journal.begin("op_1", { phase: "p", operation: "o" });
    const first = store.journal.complete("op_1", { b: 2, a: 1 });
    const second = store.journal.complete("op_1", { a: 1, b: 2 });
    expect(second).toEqual(first);
    expect(() => store.journal.complete("op_1", { a: 2 })).toThrow(JournalConflictError);
    expect(store.journal.get("op_1")?.result).toEqual({ a: 1, b: 2 });
  });

  it("pauses an unfinished operation and persists across reopening", () => {
    const dir = sb.dir();
    const store = sb.openLeased(dir);
    store.runs.create(makeRun());
    store.journal.begin("op_1", { phase: "p", operation: "o" });
    expect(store.journal.pause("op_1", "waiting for human").status).toBe("paused");
    store.journal.begin("op_2", { phase: "p", operation: "o" });
    store.journal.complete("op_2", null);
    expect(() => store.journal.pause("op_2", "late")).toThrow(JournalConflictError);
    store.close();

    const reopened = sb.openLeased(dir);
    expect(reopened.journal.get("op_1")).toMatchObject({ status: "paused", pauseReason: "waiting for human" });
    expect(reopened.journal.list().map((e) => e.key)).toEqual(["op_1", "op_2"]);
  });
});
