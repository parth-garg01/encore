import { describe, expect, it } from "vitest";
import { effectivePattern } from "../src/case-runner.ts";

describe("effectivePattern", () => {
  it.each(["single", "duplicate-sequential", "duplicate-concurrent"] as const)("%s: only a control drops it", (deliveryPattern) => {
    expect(effectivePattern("control", { deliveryPattern })).toBe("single");
    expect(effectivePattern("exercise", { deliveryPattern })).toBe(deliveryPattern);
    expect(effectivePattern("replay", { deliveryPattern })).toBe(deliveryPattern);
  });
});
