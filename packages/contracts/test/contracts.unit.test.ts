import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  assertCaseTransition,
  assertRepairTransition,
  assertCompatibleSchema,
  Candidate,
  CaseRecord,
  canonicalJson,
  EventRecord,
  finalVerification,
  findingFingerprint,
  ManifestError,
  OrderInput,
  operationKey,
  parseManifest,
  plainText,
  redact,
  ScoutDecision,
  MaintainerDecision,
  TransitionError,
} from "../src/index.ts";

const fixtures = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8"));

describe("order input", () => {
  const orders = fixtures("orders.json");
  it("accepts the ₹500 acceptance orders A and B", () => {
    expect(OrderInput.parse(orders.orderA).amountPaise).toBe(50000);
    expect(OrderInput.parse(orders.orderB).orderId).toBe("B");
  });
  it("rejects invalid amounts and currencies", () => {
    expect(OrderInput.safeParse({ ...orders.orderA, amountPaise: 0 }).success).toBe(false);
    expect(OrderInput.safeParse({ ...orders.orderA, amountPaise: 12.5 }).success).toBe(false);
    expect(OrderInput.safeParse({ ...orders.orderA, currency: "inr" }).success).toBe(false);
    expect(OrderInput.safeParse({ ...orders.orderA, recipient: "real@gmail.com" }).success).toBe(false);
  });
});

describe("state machines", () => {
  it("allows the documented case path and rejects skipping the control", () => {
    expect(() => assertCaseTransition("planned", "control")).not.toThrow();
    expect(() => assertCaseTransition("checking", "reproduced")).not.toThrow();
    expect(() => assertCaseTransition("planned", "exercising")).toThrow(TransitionError);
    expect(() => assertCaseTransition("passed", "checking")).toThrow(TransitionError);
  });
  it("permits one bounded second edit, then forces human review", () => {
    expect(() => assertRepairTransition("proposed", "editing", 1)).not.toThrow();
    expect(() => assertRepairTransition("replaying", "editing", 1)).not.toThrow();
    expect(() => assertRepairTransition("replaying", "editing", 2)).toThrow(/budget exhausted/);
    expect(() => assertRepairTransition("quality_pending", "ready_for_review", 2)).not.toThrow();
    expect(() => assertRepairTransition("editing", "ready_for_review", 1)).toThrow(TransitionError);
  });
});

describe("manifest validation (T20)", () => {
  const good = fixtures("manifest.checkout.json");
  it("accepts the checkout manifest", () => {
    expect(parseManifest(good).adapterId).toBe("bullmq-checkout@1");
  });
  it.each([
    ["absolute path", { ...good, sourceRoot: "/etc" }],
    ["parent escape", { ...good, entry: { ...good.entry, worker: "../../outside.ts" } }],
    ["remote URL", { ...good, sourceRoot: "https://example.com/repo" }],
    ["unknown hook", { ...good, hooks: ["H9"] }],
    ["arbitrary command", { ...good, command: "rm -rf /" }],
    ["shell metacharacters", { ...good, editablePaths: ["src/$(whoami).ts"] }],
  ])("rejects %s", (_label, bad) => {
    expect(() => parseManifest(bad)).toThrow(ManifestError);
  });
  it("returns an actionable compatibility error for unknown adapters", () => {
    expect(() => parseManifest({ ...good, adapterId: "django-celery@1" })).toThrow(/Unsupported adapter.*bullmq-checkout@1/);
  });
});

describe("schema compatibility", () => {
  it("rejects incompatible schema versions", () => {
    expect(() => assertCompatibleSchema({ schemaVersion: "encore/2" })).toThrow(/incompatible/);
    expect(() => assertCompatibleSchema({})).toThrow(/incompatible/);
  });
  it("parses the fixture event stream and every event is marked as a fixture", () => {
    const { events } = fixtures("sample-events.json");
    const parsed = events.map((e: unknown) => EventRecord.parse(e));
    expect(parsed.every((e: { fixture: boolean }) => e.fixture)).toBe(true);
    const seqs = parsed.map((e: { seq: number }) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  });
  it("rejects model output carrying unknown executable fields", () => {
    const decision = {
      hook: "H2",
      deliveryPattern: "single",
      interruptions: 1,
      orderCount: 1,
      includeTwinOrder: true,
      includeDeclined: false,
      providerDelayMs: 0,
      reason: "charge before order write",
      sourceRefs: ["src/worker.ts:20"],
    };
    expect(ScoutDecision.safeParse(decision).success).toBe(true);
    expect(ScoutDecision.safeParse({ ...decision, shell: "curl evil" }).success).toBe(false);
    expect(
      MaintainerDecision.safeParse({ strategy: "rm -rf", rationale: "x", filesToTouch: [], regressionTestIdea: "", risks: [] }).success,
    ).toBe(false);
  });
  it("requires a full source SHA on cases", () => {
    const r = CaseRecord.safeParse({ sourceSha: "abc" });
    expect(r.success).toBe(false);
  });
});

describe("keys and fingerprints", () => {
  const base = { runId: "run_x1234", scenario: "s1", sourceSha: "a".repeat(40), phase: "exercise", operation: "lab.run", attempt: 1 };
  it("derives the same key for a restarted attempt and a new key for a new attempt", () => {
    expect(operationKey(base)).toBe(operationKey({ ...base }));
    expect(operationKey(base)).not.toBe(operationKey({ ...base, attempt: 2 }));
  });
  it("is independent of key order", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));
  });
  it("groups duplicate findings regardless of invariant order", () => {
    const a = findingFingerprint({
      target: "checkout",
      hook: "H2",
      invariants: ["one-charge-per-order", "no-orphan-effects"],
      deliveryPattern: "single",
    });
    const b = findingFingerprint({
      target: "checkout",
      hook: "H2",
      invariants: ["no-orphan-effects", "one-charge-per-order"],
      deliveryPattern: "single",
    });
    expect(a).toBe(b);
  });
});

describe("sanitization", () => {
  it("redacts tokens and connection secrets", () => {
    const s = redact("token=sqp_abcdefghijklmnopqrstuvwx and postgres://u:pw@localhost/db and sk-ant-abcdefghijkl");
    expect(s).not.toMatch(/sqp_abc|:pw@|sk-ant-abc/);
  });
  it("renders markup as inert text and strips control characters", () => {
    expect(plainText("<script>x</script>\u0007ok")).toBe("<script>x</script>ok");
  });
});

describe("finalVerification (D-024)", () => {
  const entry = (verdict: "pass" | "fail", attempt?: number) => ({
    caseId: "case_0001",
    verdict,
    ...(attempt === undefined ? {} : { attempt }),
  });
  const verdicts = (attempt: number, verification: Candidate["verification"]) =>
    finalVerification({ attempt, verification }).map((v) => v.verdict);

  it("keeps the attempt number when a record is parsed", () => {
    expect(Candidate.shape.verification.parse([entry("pass", 2)])).toEqual([entry("pass", 2)]);
    expect(Candidate.shape.verification.safeParse([entry("pass", 3)]).success).toBe(false);
  });
  it("gives every entry of the current attempt and no earlier one", () => {
    expect(verdicts(2, [entry("fail", 1), entry("pass", 2), entry("pass", 2)])).toEqual(["pass", "pass"]);
    expect(verdicts(2, [entry("pass", 1), entry("pass", 2), entry("fail", 2)])).toEqual(["pass", "fail"]);
    expect(verdicts(2, [entry("pass", 1)])).toEqual([]);
  });
  it("reads old records by position", () => {
    expect(verdicts(1, [entry("pass")])).toEqual(["pass"]);
    expect(verdicts(2, [entry("fail"), entry("pass")])).toEqual(["pass"]);
    expect(verdicts(2, [entry("pass")])).toEqual([]);
    expect(verdicts(1, [])).toEqual([]);
  });
});
