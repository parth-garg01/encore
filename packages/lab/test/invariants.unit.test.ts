import { describe, expect, it } from "vitest";
import type { OrderInput } from "@encore/contracts";
import { checkInvariants, conflictingInputs, decideVerdict, expectedCounts, referenceInputs } from "../src/invariants.ts";
import type {
  ChargeRow,
  InvariantInputs,
  InvariantReport,
  JobStateRow,
  OrderRow,
  ReceiptRow,
  StoredInputRow,
  SubmissionResult,
} from "../src/invariants.ts";

const ALL = [
  "one-charge-per-order",
  "one-order-per-order",
  "one-receipt-per-order",
  "effects-match-input",
  "no-orphan-effects",
  "jobs-terminal",
] as const;

function input(orderId: string, over: Partial<OrderInput> = {}): OrderInput {
  return {
    orderId,
    customerId: "cust_1",
    amountPaise: 50000,
    currency: "INR",
    paymentToken: "tok_ok",
    recipient: `${orderId.toLowerCase()}@example.test`,
    ...over,
  };
}
function charge(id: string, i: OrderInput, over: Partial<ChargeRow> = {}): ChargeRow {
  return {
    id,
    orderRef: i.orderId,
    customerId: i.customerId,
    amountPaise: i.amountPaise,
    currency: i.currency,
    status: "succeeded",
    idempotencyKey: null,
    createdAt: "2026-01-01T00:00:00Z",
    ...over,
  };
}
function order(id: string, i: OrderInput, chargeId: string, over: Partial<OrderRow> = {}): OrderRow {
  return {
    id,
    orderId: i.orderId,
    customerId: i.customerId,
    amountPaise: i.amountPaise,
    currency: i.currency,
    chargeId,
    createdAt: "t",
    ...over,
  };
}
function receipt(id: string, i: OrderInput, chargeId: string | null, over: Partial<ReceiptRow> = {}): ReceiptRow {
  return {
    id,
    orderRef: i.orderId,
    recipient: i.recipient,
    chargeId,
    amountPaise: i.amountPaise,
    currency: i.currency,
    idempotencyKey: null,
    createdAt: "t",
    ...over,
  };
}
function stored(i: OrderInput, over: Partial<StoredInputRow> = {}): StoredInputRow {
  return {
    orderId: i.orderId,
    customerId: i.customerId,
    amountPaise: i.amountPaise,
    currency: i.currency,
    paymentToken: i.paymentToken,
    recipient: i.recipient,
    ...over,
  };
}
function sub(i: OrderInput, status: SubmissionResult["status"] = "accepted", kind: SubmissionResult["kind"] = "order"): SubmissionResult {
  return { input: i, kind, status, httpStatus: status === "conflict" ? 409 : 202 };
}
function job(orderId: string, state: JobStateRow["state"] = "completed"): JobStateRow {
  return { orderId, jobId: `job_${orderId}`, state };
}

/** A fully clean world for the given inputs. */
function clean(inputs: OrderInput[]): InvariantInputs {
  const refs = referenceInputs(inputs).filter((i) => i.paymentToken === "tok_ok");
  return {
    inputs,
    submissions: referenceInputs(inputs).map((i) => sub(i)),
    storedInputs: referenceInputs(inputs).map((i) => stored(i)),
    charges: refs.map((i) => charge(`ch_${i.orderId}`, i)),
    orders: refs.map((i) => order(`ord_${i.orderId}`, i, `ch_${i.orderId}`)),
    receipts: refs.map((i) => receipt(`rc_${i.orderId}`, i, `ch_${i.orderId}`)),
    attempts: [],
    jobs: referenceInputs(inputs).map((i) => job(i.orderId)),
    expectedInvariants: [...ALL],
  };
}
function failed(r: InvariantReport) {
  return r.results.filter((x) => !x.ok).map((x) => `${x.invariant}:${x.orderId}`);
}

const A = input("order-A");
const B = input("order-B");

describe("input helpers", () => {
  it("referenceInputs keeps the first occurrence per orderId", () => {
    const later = input("order-A", { amountPaise: 1 });
    expect(referenceInputs([A, B, A, later])).toEqual([A, B]);
  });
  it("conflictingInputs returns later inputs that differ", () => {
    const later = input("order-A", { amountPaise: 1 });
    expect(conflictingInputs([A, B, { ...A }, later])).toEqual([later]);
    expect(conflictingInputs([A, B])).toEqual([]);
  });
  it("expectedCounts is 1/1/1 for tok_ok and 0/0/0 for tok_decline", () => {
    const d = input("order-D", { paymentToken: "tok_decline" });
    expect(expectedCounts([A, d, A])).toEqual([
      { orderId: "order-A", charges: 1, orders: 1, receipts: 1 },
      { orderId: "order-D", charges: 0, orders: 0, receipts: 0 },
    ]);
  });
});

describe("checkInvariants", () => {
  it("clean single order passes", () => {
    const r = checkInvariants(clean([A]));
    expect(r.violated).toEqual([]);
    expect(failed(r)).toEqual([]);
    expect(r.counts).toEqual([{ orderId: "order-A", charges: 1, successfulCharges: 1, orders: 1, receipts: 1, attempts: 0 }]);
    for (const x of r.results) {
      expect(x.expected.length).toBeLessThanOrEqual(500);
      expect(x.observed.length).toBeLessThanOrEqual(500);
    }
  });

  it("acceptance story: order A double-charged, order B clean", () => {
    const x = clean([A, B]);
    x.charges.push(charge("ch_dup", A));
    const r = checkInvariants(x);
    expect(r.violated).toEqual(["one-charge-per-order", "no-orphan-effects"]);
    expect(failed(r)).toEqual(["one-charge-per-order:order-A", "no-orphan-effects:order-A"]);
    const one = r.results.find((y) => y.invariant === "one-charge-per-order" && y.orderId === "order-A")!;
    expect(one.observed).toContain("2 successful charges");
    expect(one.observed).toContain("ch_dup");
    expect(r.results.filter((y) => y.orderId === "order-B").every((y) => y.ok)).toBe(true);
    expect(r.counts[0]).toMatchObject({ orderId: "order-A", charges: 2, successfulCharges: 2, orders: 1 });
  });

  it("H2-style missing order fails", () => {
    const x = clean([A]);
    x.orders = [];
    x.receipts = [];
    const r = checkInvariants(x);
    expect(r.violated).toContain("one-order-per-order");
    expect(r.violated).toContain("one-receipt-per-order");
    expect(r.violated).toContain("no-orphan-effects");
    expect(r.violated).not.toContain("one-charge-per-order");
  });

  it("H4 duplicate everything fails all three count invariants", () => {
    const x = clean([A]);
    x.charges.push(charge("ch_2", A));
    x.orders.push(order("ord_2", A, "ch_2"));
    x.receipts.push(receipt("rc_2", A, "ch_2"));
    const r = checkInvariants(x);
    expect(r.violated).toEqual(["one-charge-per-order", "one-order-per-order", "one-receipt-per-order"]);
  });

  it("two equal-value orders with 1/1/1 each pass", () => {
    const r = checkInvariants(clean([A, B]));
    expect(r.violated).toEqual([]);
  });

  it("customer+amount dedup outcome fails for B", () => {
    const x = clean([A, B]);
    x.charges = x.charges.filter((c) => c.orderRef === "order-A");
    x.orders = x.orders.filter((o) => o.orderId === "order-A");
    x.receipts = x.receipts.filter((c) => c.orderRef === "order-A");
    const r = checkInvariants(x);
    expect(failed(r)).toEqual(["one-charge-per-order:order-B", "one-order-per-order:order-B", "one-receipt-per-order:order-B"]);
  });

  it("amount mismatch in the order row fails effects-match-input", () => {
    const x = clean([A]);
    x.orders[0] = order("ord_order-A", A, "ch_order-A", { amountPaise: 5000 });
    const r = checkInvariants(x);
    expect(r.violated).toEqual(["effects-match-input"]);
    expect(r.results.find((y) => !y.ok)!.observed).toContain("amountPaise 5000 != 50000");
  });

  it("charge or receipt that does not match the input fails effects-match-input", () => {
    const x = clean([A]);
    x.charges[0] = charge("ch_order-A", A, { customerId: "cust_other" });
    x.receipts[0] = receipt("rc_order-A", A, "ch_order-A", { recipient: "x@example.test" });
    const r = checkInvariants(x);
    expect(r.violated).toEqual(["effects-match-input"]);
  });

  it("order whose chargeId is unknown is an orphan", () => {
    const x = clean([A]);
    x.orders[0] = order("ord_order-A", A, "ch_nowhere");
    const r = checkInvariants(x);
    expect(r.violated).toContain("no-orphan-effects");
    expect(r.violated).toContain("effects-match-input");
    const g = r.results.find((y) => y.invariant === "no-orphan-effects" && y.orderId === null)!;
    expect(g.ok).toBe(false);
    expect(g.observed).toContain("ch_nowhere");
  });

  it("effects for unknown or null order refs are orphans", () => {
    const x = clean([A]);
    x.charges.push(charge("ch_null", A, { orderRef: null }), charge("ch_ghost", A, { orderRef: "order-Z" }));
    x.receipts.push(receipt("rc_ghost", A, null, { orderRef: "order-Z" }));
    const r = checkInvariants(x);
    const g = r.results.find((y) => y.invariant === "no-orphan-effects" && y.orderId === null)!;
    expect(g.ok).toBe(false);
    expect(g.observed).toContain("ch_null");
    expect(g.observed).toContain("ch_ghost");
    expect(g.observed).toContain("rc_ghost");
  });

  it("stored input missing or mutated fails effects-match-input", () => {
    const missing = clean([A]);
    missing.storedInputs = [];
    expect(checkInvariants(missing).violated).toEqual(["effects-match-input"]);
    const mutated = clean([A]);
    mutated.storedInputs = [stored(A, { amountPaise: 1 })];
    expect(checkInvariants(mutated).violated).toEqual(["effects-match-input"]);
  });

  it("declined order with no effects passes; with an order row fails", () => {
    const d = input("order-D", { paymentToken: "tok_decline" });
    const x = clean([A, d]);
    x.charges.push(charge("ch_declined", d, { status: "declined" }));
    x.expectedInvariants = [...ALL];
    const ok = checkInvariants(x);
    expect(ok.violated).toEqual([]);
    expect(ok.results.some((y) => y.invariant === "declined-has-no-effects" && y.orderId === "order-D" && y.ok)).toBe(true);
    expect(ok.counts.find((c) => c.orderId === "order-D")).toMatchObject({ charges: 1, successfulCharges: 0 });

    x.orders.push(order("ord_d", d, "ch_declined"));
    const bad = checkInvariants(x);
    expect(bad.violated).toContain("declined-has-no-effects");
  });

  it("declined order with a successful charge fails", () => {
    const d = input("order-D", { paymentToken: "tok_decline" });
    const x = clean([d]);
    x.charges.push(charge("ch_d", d));
    const r = checkInvariants(x);
    expect(r.violated).toContain("declined-has-no-effects");
  });

  describe("conflicting reuse", () => {
    const conflict = input("order-A", { amountPaise: 99999 });
    it("rejected with stored input unchanged passes", () => {
      const x = clean([A]);
      x.inputs = [A, conflict];
      x.submissions.push(sub(conflict, "conflict"));
      const r = checkInvariants(x);
      expect(r.violated).toEqual([]);
      expect(r.results.some((y) => y.invariant === "conflicting-reuse-rejected" && y.ok)).toBe(true);
    });
    it("accepted conflicting reuse fails", () => {
      const x = clean([A]);
      x.inputs = [A, conflict];
      x.submissions.push(sub(conflict, "accepted"));
      expect(checkInvariants(x).violated).toEqual(["conflicting-reuse-rejected"]);
    });
    it("mutated stored input fails", () => {
      const x = clean([A]);
      x.inputs = [A, conflict];
      x.submissions.push(sub(conflict, "conflict"));
      x.storedInputs = [stored(conflict)];
      const r = checkInvariants(x);
      expect(r.violated).toContain("conflicting-reuse-rejected");
      expect(r.violated).toContain("effects-match-input");
    });
  });

  describe("jobs-terminal", () => {
    it.each(["active", "timeout", "waiting", "missing"] as const)("%s fails", (state) => {
      const x = clean([A]);
      x.jobs = [job("order-A", state)];
      expect(checkInvariants(x).violated).toEqual(["jobs-terminal"]);
    });
    it.each(["failed", "stalled", "completed"] as const)("%s is terminal", (state) => {
      const x = clean([A]);
      x.jobs = [job("order-A", state)];
      expect(checkInvariants(x).violated).toEqual([]);
    });
    it("accepted order without any job row fails", () => {
      const x = clean([A]);
      x.jobs = [];
      expect(checkInvariants(x).violated).toEqual(["jobs-terminal"]);
    });
  });

  it("only evaluates declared invariants (plus implied ones)", () => {
    const x = clean([A]);
    x.expectedInvariants = ["one-charge-per-order"];
    expect(new Set(checkInvariants(x).results.map((r) => r.invariant))).toEqual(new Set(["one-charge-per-order"]));
  });
});

describe("decideVerdict", () => {
  const passing: InvariantReport = checkInvariants(clean([A]));
  const failing: InvariantReport = (() => {
    const x = clean([A]);
    x.charges.push(charge("ch_dup", A));
    return checkInvariants(x);
  })();
  const base = {
    report: passing,
    infraError: null,
    timedOut: false,
    timeoutMs: 60000,
    hook: null,
    interruptionsPlanned: 0,
    interruptionsDone: 0,
    unexpectedWorkerExit: null,
  };

  it("passes when everything holds", () => {
    expect(decideVerdict(base).verdict).toBe("pass");
  });
  it("fails and names each violated invariant with the first observed value", () => {
    const v = decideVerdict({ ...base, report: failing });
    expect(v.verdict).toBe("fail");
    expect(v.reason).toContain("one-charge-per-order");
    expect(v.reason).toContain("no-orphan-effects");
    expect(v.reason).toContain("ch_dup");
    expect(v.reason.length).toBeLessThanOrEqual(1000);
  });
  it("infra error blocks, above everything else", () => {
    const v = decideVerdict({
      ...base,
      report: failing,
      infraError: "postgres down",
      timedOut: true,
      hook: "H2",
      unexpectedWorkerExit: "SIGKILL",
    });
    expect(v.verdict).toBe("blocked");
    expect(v.reason).toContain("postgres down");
  });
  it("unreached hook is inconclusive", () => {
    const v = decideVerdict({ ...base, report: failing, hook: "H2", interruptionsPlanned: 1, interruptionsDone: 0, timedOut: true });
    expect(v).toEqual({ verdict: "inconclusive", reason: "scheduled hook H2 was never reached" });
  });
  it("partial interruptions are inconclusive, before unexpected exit and timeout", () => {
    const v = decideVerdict({
      ...base,
      report: failing,
      hook: "H2",
      interruptionsPlanned: 2,
      interruptionsDone: 1,
      unexpectedWorkerExit: "code 1",
      timedOut: true,
    });
    expect(v.verdict).toBe("inconclusive");
    expect(v.reason).toContain("1 of 2");
  });
  it("unexpected worker exit is inconclusive, before timeout", () => {
    const v = decideVerdict({ ...base, report: failing, unexpectedWorkerExit: "code 1", timedOut: true });
    expect(v.verdict).toBe("inconclusive");
    expect(v.reason).toContain("code 1");
  });
  it("a timeout with violations is inconclusive, not fail", () => {
    const v = decideVerdict({ ...base, report: failing, timedOut: true, timeoutMs: 1234 });
    expect(v).toEqual({ verdict: "inconclusive", reason: "queue did not settle within 1234 ms" });
  });
  it("completed interruptions with violations fail", () => {
    const v = decideVerdict({ ...base, report: failing, hook: "H2", interruptionsPlanned: 1, interruptionsDone: 1 });
    expect(v.verdict).toBe("fail");
  });
});

describe("a submission without an answer from the target", () => {
  const decide = (x: InvariantInputs, control = false) =>
    decideVerdict({
      report: checkInvariants(x),
      infraError: null,
      timedOut: false,
      timeoutMs: 60000,
      hook: null,
      interruptionsPlanned: 0,
      interruptionsDone: 0,
      unexpectedWorkerExit: null,
      control,
    });
  const unanswered = (i: OrderInput, kind: SubmissionResult["kind"] = "order"): SubmissionResult => ({
    input: i,
    kind,
    status: "error",
    httpStatus: null,
  });
  /** Order B never got an answer and left no rows; order A is clean. */
  const lostB = (): InvariantInputs => {
    const x = clean([A]);
    x.inputs = [A, B];
    x.submissions.push(unanswered(B));
    return x;
  };

  it("missing effects alone are inconclusive, and blocked in the control", () => {
    const v = decide(lostB());
    expect(v).toEqual({ verdict: "inconclusive", reason: "submission not confirmed by the target: order order-B (no HTTP answer)" });
    expect(decide(lostB(), true).verdict).toBe("blocked");
    // The failed checks stay visible in the evidence.
    expect(checkInvariants(lostB()).violated).toContain("one-charge-per-order");
  });

  it("an order that arrived but was still being processed is inconclusive", () => {
    const x = lostB();
    x.storedInputs.push(stored(B));
    x.charges.push(charge("ch_B", B));
    x.jobs.push(job("order-B", "active"));
    expect(decide(x).verdict).toBe("inconclusive");
  });

  it("never passes, even when every effect is present", () => {
    const x = clean([A]);
    x.submissions = [unanswered(A)];
    expect(decide(x).verdict).toBe("inconclusive");
    const delivery = clean([A]);
    delivery.submissions.push(unanswered(A, "delivery"));
    expect(decide(delivery).verdict).toBe("inconclusive");
  });

  it("two successful charges for the affected order still fail", () => {
    const x = clean([A]);
    x.submissions = [unanswered(A)];
    x.charges.push(charge("ch_dup", A));
    const v = decide(x);
    expect(v.verdict).toBe("fail");
    expect(v.reason).toContain("one-charge-per-order (order-A): 2 successful charges");
    expect(decide(x, true).verdict).toBe("fail");
  });

  it.each<[string, (x: InvariantInputs) => void]>([
    ["a duplicate charge", (x) => x.charges.push(charge("ch_dup", A))],
    ["a lost order", (x) => (x.orders = [])],
    ["a missing receipt", (x) => (x.receipts = [])],
  ])("%s of another, answered order still fails, and only that is named", (_name, damage) => {
    const x = lostB();
    damage(x);
    const v = decide(x);
    expect(v.verdict).toBe("fail");
    expect(v.reason).toContain("order-A");
    expect(v.reason).not.toContain("order-B");
  });

  it("a lost order still fails when only the extra delivery had no answer", () => {
    const x = clean([A]);
    x.submissions.push(unanswered(A, "delivery"));
    x.orders = [];
    expect(decide(x).verdict).toBe("fail");
  });

  it("a wrong amount on the affected order still fails", () => {
    const x = clean([A]);
    x.submissions = [unanswered(A)];
    x.charges[0] = charge("ch_order-A", A, { amountPaise: 1 });
    expect(decide(x).verdict).toBe("fail");
  });

  it("an HTTP 500 is treated in the same way", () => {
    const x = lostB();
    x.submissions = [sub(A), { ...unanswered(B), httpStatus: 500 }];
    expect(decide(x)).toEqual({ verdict: "inconclusive", reason: "submission not confirmed by the target: order order-B (HTTP 500)" });
  });

  describe("with a declined payment", () => {
    const d = input("order-D", { paymentToken: "tok_decline" });
    const declined = (): InvariantInputs => {
      const x = clean([A, d]);
      x.charges.push(charge("ch_declined", d, { status: "declined" }));
      return x;
    };
    it("a normal declined payment passes, in the control too", () => {
      expect(decide(declined()).verdict).toBe("pass");
      expect(decide(declined(), true).verdict).toBe("pass");
    });
    it("no answer for the declined order is inconclusive, and a successful charge for it fails", () => {
      const x = declined();
      x.submissions = [sub(A), unanswered(d)];
      expect(decide(x).verdict).toBe("inconclusive");
      x.charges.push(charge("ch_wrong", d));
      expect(decide(x).verdict).toBe("fail");
    });
  });

  describe("with a conflicting reuse", () => {
    const conflict = input("order-A", { amountPaise: 99999 });
    it("no answer to the conflicting input is inconclusive; a changed stored input fails", () => {
      const x = clean([A]);
      x.inputs = [A, conflict];
      x.submissions.push(unanswered(conflict));
      expect(decide(x).verdict).toBe("inconclusive");
      x.storedInputs = [stored(conflict)];
      expect(decide(x).verdict).toBe("fail");
    });
    it("the conflicting input may win when the first one had no answer", () => {
      const x = clean([conflict]);
      x.inputs = [A, conflict];
      x.submissions = [unanswered(A), sub(conflict)];
      expect(decide(x).verdict).toBe("inconclusive");
    });
  });
});
