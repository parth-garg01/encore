import { describe, expect, it } from "vitest";
import { mapJobState, startBarrierServer } from "@encore/lab";
import type { BarrierHold } from "@encore/lab";

const post = (url: string, body: unknown) =>
  fetch(`${url}/barrier`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("barrier server", () => {
  it("passes non-matching hooks, holds the scheduled one once per interruption on the locked order, and rejects other labs", async () => {
    const holds: BarrierHold[] = [];
    const server = await startBarrierServer(
      { labId: "lab_x", hook: "H2", interruptions: 2, targetOrderId: null },
      { onHold: (h) => holds.push(h) },
    );
    try {
      expect((await post(server.url, { hook: "H0", ctx: { orderId: "A" }, pid: 10, labId: "lab_x" })).status).toBe(200);
      expect((await post(server.url, { hook: "H2", ctx: { orderId: "A" }, pid: 10, labId: "lab_other" })).status).toBe(403);
      expect((await post(server.url, { hook: "H9", ctx: {}, pid: 10, labId: "lab_x" })).status).toBe(400);

      const first = post(server.url, { hook: "H2", ctx: { orderId: "A" }, pid: 10, labId: "lab_x" });
      await expect.poll(() => holds.length).toBe(1);
      // Another order passes while A is locked.
      expect((await post(server.url, { hook: "H2", ctx: { orderId: "B" }, pid: 10, labId: "lab_x" })).status).toBe(200);
      holds[0]!.release();
      holds[0]!.release(); // idempotent
      expect((await first).status).toBe(200);

      const second = post(server.url, { hook: "H2", ctx: { orderId: "A" }, pid: 11, labId: "lab_x" });
      await expect.poll(() => holds.length).toBe(2);
      holds[1]!.release();
      await second;
      // Interruptions consumed: no more holds.
      expect((await post(server.url, { hook: "H2", ctx: { orderId: "A" }, pid: 12, labId: "lab_x" })).status).toBe(200);
      expect(server.interruptionsDone()).toBe(2);
      expect(server.passes().filter((p) => p.held)).toHaveLength(2);
    } finally {
      await server.close();
    }
  });

  it("a discarded hold is not counted, and the barrier holds the next arrival instead (D-032)", async () => {
    const holds: BarrierHold[] = [];
    const server = await startBarrierServer(
      { labId: "lab_z", hook: "H2", interruptions: 2, targetOrderId: "A" },
      { onHold: (h) => holds.push(h) },
    );
    const arrive = (pid: number, signal?: AbortSignal) =>
      fetch(`${server.url}/barrier`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hook: "H2", ctx: { orderId: "A" }, pid, labId: "lab_z" }),
        ...(signal ? { signal } : {}),
      });
    try {
      const first = arrive(10);
      await expect.poll(() => holds.length).toBe(1);
      const gone = new AbortController();
      const second = arrive(10, gone.signal).catch(() => null);
      await expect.poll(() => holds.length).toBe(2);
      holds[0]!.release();
      await first;
      // The client of the second hold is gone, as after a kill; discarding it still arms the barrier again, once.
      gone.abort();
      await second;
      holds[1]!.discard();
      holds[1]!.discard();
      expect(server.interruptionsDone()).toBe(1);

      const third = arrive(11);
      await expect.poll(() => holds.length).toBe(3);
      holds[2]!.release();
      await third;
      expect((await arrive(11)).status).toBe(200);
      expect(holds).toHaveLength(3);
      expect(server.interruptionsDone()).toBe(2);
    } finally {
      await server.close();
    }
  });

  it("close() releases a pending hold", async () => {
    const holds: BarrierHold[] = [];
    const server = await startBarrierServer(
      { labId: "lab_y", hook: "H3", interruptions: 1, targetOrderId: "A" },
      { onHold: (h) => holds.push(h) },
    );
    const pending = post(server.url, { hook: "H3", ctx: { orderId: "A" }, pid: 5, labId: "lab_y" });
    await expect.poll(() => holds.length).toBe(1);
    await server.close();
    expect((await pending).status).toBe(200);
  });
});

describe("mapJobState", () => {
  it("maps BullMQ states to final job states", () => {
    expect(mapJobState("completed", undefined, false)).toBe("completed");
    expect(mapJobState("failed", "job stalled more than allowable limit", false)).toBe("stalled");
    expect(mapJobState("failed", "boom", false)).toBe("failed");
    expect(mapJobState("active", undefined, false)).toBe("active");
    expect(mapJobState("active", undefined, true)).toBe("timeout");
    expect(mapJobState("delayed", undefined, false)).toBe("waiting");
    expect(mapJobState("waiting", undefined, true)).toBe("timeout");
    expect(mapJobState("unknown", undefined, false)).toBe("missing");
  });
});
