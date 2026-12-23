import { describe, expect, it } from "vitest";
import { effectivePattern, holdSource } from "../src/case-runner.ts";

describe("effectivePattern", () => {
  it.each(["single", "duplicate-sequential", "duplicate-concurrent"] as const)("%s: only a control drops it", (deliveryPattern) => {
    expect(effectivePattern("control", { deliveryPattern })).toBe("single");
    expect(effectivePattern("exercise", { deliveryPattern })).toBe(deliveryPattern);
    expect(effectivePattern("replay", { deliveryPattern })).toBe(deliveryPattern);
  });
});

describe("holdSource (D-032)", () => {
  const PROVIDER = 5;
  const state = (stopped: number[], current: number, h0: Array<[number, string]> = [], tracesH0 = true) => ({
    providerPid: PROVIDER,
    currentWorkerPid: current,
    stoppedPids: new Set(stopped),
    tracesH0,
    passedH0: (pid: number, orderId: unknown) => h0.some(([p, o]) => p === pid && o === orderId),
  });
  const at = (hook: "H1" | "H2", pid: number) => ({ hook, pid, ctx: { orderId: "A" } });

  it("a hold of the current worker is an interruption, one of a stopped worker is stale, and any other pid is unknown", () => {
    expect(holdSource(at("H2", 10), state([], 10))).toBe("current");
    expect(holdSource(at("H2", 10), state([10], 11))).toBe("stale");
    expect(holdSource(at("H2", 11), state([10], 11))).toBe("current");
    expect(holdSource(at("H2", 99), state([10], 11))).toBe("unknown");
  });

  it("H1 belongs to the replacement only when that worker passed H0 for the same order", () => {
    expect(holdSource(at("H1", PROVIDER), state([], 10))).toBe("current");
    expect(holdSource(at("H1", PROVIDER), state([10], 10, [[10, "A"]]))).toBe("stale");
    expect(holdSource(at("H1", PROVIDER), state([10], 11, [[10, "A"]]))).toBe("stale");
    expect(holdSource(at("H1", PROVIDER), state([10], 11, [[11, "B"]]))).toBe("stale");
    expect(holdSource(at("H1", PROVIDER), state([10], 11, [[11, "A"]]))).toBe("current");
    expect(holdSource(at("H1", PROVIDER), state([10], 11, [], false))).toBe("current");
    expect(holdSource(at("H1", 10), state([10], 11))).toBe("unknown");
  });
});
