import { hostname } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { LeaseHeldError, StaleWriterError } from "../src/index.ts";
import { caseId, makeCase, makeRun, Sandbox } from "./fixtures.ts";

const sb = new Sandbox();
afterEach(() => sb.cleanup());

describe("lease", () => {
  it("rejects a second live owner, then hands over after expiry with a new generation", () => {
    const dir = sb.dir();
    let now = 1_000_000;
    const a = sb.open(dir, { clock: () => now });
    expect(a.lease.acquire({ owner: "a", ttlMs: 10_000 })).toEqual({ generation: 1 });
    a.runs.create(makeRun());
    a.cases.insert(makeCase(1), 1);

    const b = sb.open(dir, { clock: () => now });
    expect(() => b.lease.acquire({ owner: "b" })).toThrow(LeaseHeldError);
    expect(b.generation).toBeNull();
    // a non-owner without a lease cannot write either
    expect(() => b.cases.insert(makeCase(2), 2)).toThrow(StaleWriterError);

    now += 10_001;
    expect(b.lease.acquire({ owner: "b" })).toEqual({ generation: 2 });
    expect(b.lease.current()).toMatchObject({ owner: "b", generation: 2 });

    // the first store lost the lease: every write is rejected and nothing is written
    expect(() => a.cases.transition(caseId(1), "control", "late")).toThrow(StaleWriterError);
    expect(() => a.cases.insert(makeCase(3), 3)).toThrow(StaleWriterError);
    expect(() => a.counters.incr("modelCalls")).toThrow(StaleWriterError);
    expect(() => a.events.append({ actor: "controller", action: "x.y", status: "info", correlationId: "c" })).toThrow(StaleWriterError);
    expect(() => a.lease.heartbeat()).toThrow(StaleWriterError);
    expect(() => a.checkpoints.save({ workflowKey: "w", workflowFingerprint: "f", step: "s", checkpoint: {} })).toThrow(StaleWriterError);

    expect(b.cases.list().map((c) => c.caseId)).toEqual([caseId(1)]);
    expect(b.cases.get(caseId(1))?.phase).toBe("planned");
    expect(b.counters.get()).toEqual({});
    expect(b.events.lastSeq()).toBe(0);
    expect(b.checkpoints.list()).toEqual([]);

    // the new owner writes freely
    expect(b.cases.transition(caseId(1), "control", "ok").phase).toBe("control");
  });

  it("heartbeat extends the lease; release frees it; the same owner may re-acquire", () => {
    const dir = sb.dir();
    let now = 5_000;
    const a = sb.open(dir, { clock: () => now });
    a.lease.acquire({ owner: "a", ttlMs: 1_000 });
    now += 900;
    a.lease.heartbeat();
    expect(a.lease.current()?.expiresAt).toBe(now + 1_000);

    const b = sb.open(dir, { clock: () => now });
    now += 900;
    expect(() => b.lease.acquire({ owner: "b" })).toThrow(LeaseHeldError);
    a.lease.release();
    expect(b.lease.acquire({ owner: "b" }).generation).toBe(2);
    expect(() => a.lease.heartbeat()).toThrow(StaleWriterError);

    // same owner restarting takes over immediately
    const b2 = sb.open(dir, { clock: () => now });
    expect(b2.lease.acquire({ owner: "b" }).generation).toBe(3);
    expect(() => b.runs.get()).not.toThrow();
    expect(() => b.counters.incr("x")).toThrow(StaleWriterError);
  });

  it("takes over from a dead process on the same host before the lease expires", () => {
    const dir = sb.dir();
    const first = sb.open(dir);
    first.lease.acquire({ owner: "a" });
    first.close();

    const raw = new DatabaseSync(join(dir, "state.sqlite"));
    raw.prepare("UPDATE lease SET pid=?, host=?, owner=?, expires_at=? WHERE id=1").run(999_999, hostname(), "ghost", Date.now() + 60_000);
    raw.close();

    const second = sb.open(dir);
    expect(second.lease.acquire({ owner: "b" })).toEqual({ generation: 2 });
  });

  it("does not take over from a live pid or a different host", () => {
    const dir = sb.dir();
    const first = sb.open(dir);
    first.lease.acquire({ owner: "a" });
    first.close();

    const raw = new DatabaseSync(join(dir, "state.sqlite"));
    raw.prepare("UPDATE lease SET pid=?, host=?, expires_at=? WHERE id=1").run(999_999, "some-other-host", Date.now() + 60_000);
    raw.close();

    const second = sb.open(dir);
    expect(() => second.lease.acquire({ owner: "b" })).toThrow(LeaseHeldError);
  });
});
