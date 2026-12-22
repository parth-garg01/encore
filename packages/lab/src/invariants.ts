import type { EffectCounts, FinalJobState, Hook, Invariant, InvariantResult, OrderInput } from "@encore/contracts";

// The independent verdict (PRD 6.3). Pure: it looks only at rows read from the stores, never at what the worker claims.

export interface ChargeRow {
  id: string;
  orderRef: string | null;
  customerId: string;
  amountPaise: number;
  currency: string;
  status: "succeeded" | "declined";
  idempotencyKey: string | null;
  createdAt: string;
}
export interface OrderRow {
  id: string;
  orderId: string;
  customerId: string;
  amountPaise: number;
  currency: string;
  chargeId: string;
  createdAt: string;
}
export interface ReceiptRow {
  id: string;
  orderRef: string;
  recipient: string;
  chargeId: string | null;
  amountPaise: number | null;
  currency: string | null;
  idempotencyKey: string | null;
  createdAt: string;
}
export interface AttemptRow {
  id: string;
  orderId: string;
  jobId: string;
  messageId: string | null;
  attempt: number;
  workerPid: number;
  outcome: string | null;
}
export interface StoredInputRow {
  orderId: string;
  customerId: string;
  amountPaise: number;
  currency: string;
  paymentToken: string;
  recipient: string;
}
export interface JobStateRow {
  orderId: string;
  jobId: string;
  state: FinalJobState;
}
export interface SubmissionResult {
  input: OrderInput;
  kind: "order" | "delivery";
  status: "accepted" | "exists" | "conflict" | "invalid" | "not-found" | "error";
  httpStatus: number | null;
}
/** `charges` is the number of SUCCESSFUL charges expected. */
export interface ExpectedCounts {
  orderId: string;
  charges: number;
  orders: number;
  receipts: number;
}
export interface InvariantInputs {
  /** Planned inputs, in submission order (may repeat an orderId, identically or conflicting). */
  inputs: OrderInput[];
  submissions: SubmissionResult[];
  /** Rows of the order store's immutable input table. */
  storedInputs: StoredInputRow[];
  charges: ChargeRow[];
  orders: OrderRow[];
  receipts: ReceiptRow[];
  attempts: AttemptRow[];
  jobs: JobStateRow[];
  expectedInvariants: Invariant[];
}
export interface InvariantReport {
  counts: EffectCounts[];
  expected: ExpectedCounts[];
  results: InvariantResult[];
  violated: Invariant[];
  /** Failed checks that the durable rows prove even if every unanswered submission never arrived. */
  proven: InvariantResult[];
  /** Submissions without a usable answer: whether the target received them is unknown. */
  unanswered: SubmissionResult[];
}

const INPUT_FIELDS = ["orderId", "customerId", "amountPaise", "currency", "paymentToken", "recipient"] as const;

function sameInput(a: Pick<OrderInput, (typeof INPUT_FIELDS)[number]>, b: Pick<OrderInput, (typeof INPUT_FIELDS)[number]>): boolean {
  return INPUT_FIELDS.every((f) => a[f] === b[f]);
}

/** First occurrence per orderId, in order. */
export function referenceInputs(inputs: OrderInput[]): OrderInput[] {
  const seen = new Set<string>();
  const out: OrderInput[] = [];
  for (const i of inputs) {
    if (seen.has(i.orderId)) continue;
    seen.add(i.orderId);
    out.push(i);
  }
  return out;
}

/** Later inputs whose orderId matches a reference but differ in any field. */
export function conflictingInputs(inputs: OrderInput[]): OrderInput[] {
  const refs = new Map<string, OrderInput>();
  const out: OrderInput[] = [];
  for (const i of inputs) {
    const ref = refs.get(i.orderId);
    if (!ref) refs.set(i.orderId, i);
    else if (!sameInput(ref, i)) out.push(i);
  }
  return out;
}

export function expectedCounts(inputs: OrderInput[]): ExpectedCounts[] {
  return referenceInputs(inputs).map((i) => {
    const n = i.paymentToken === "tok_decline" ? 0 : 1;
    return { orderId: i.orderId, charges: n, orders: n, receipts: n };
  });
}

function clip(s: string, max = 500): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

function ids(rows: Array<{ id: string }>): string {
  return rows.length === 0 ? "none" : rows.map((r) => r.id).join(", ");
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

function groupBy<T>(rows: T[], key: (r: T) => string | null): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    if (k === null) continue;
    const list = m.get(k);
    if (list) list.push(r);
    else m.set(k, [r]);
  }
  return m;
}

export function checkInvariants(x: InvariantInputs): InvariantReport {
  const refs = referenceInputs(x.inputs);
  const conflicts = conflictingInputs(x.inputs);
  const refIds = new Set(refs.map((r) => r.orderId));

  const chargesBy = groupBy(x.charges, (c) => c.orderRef);
  const ordersBy = groupBy(x.orders, (o) => o.orderId);
  const receiptsBy = groupBy(x.receipts, (r) => r.orderRef);
  const attemptsBy = groupBy(x.attempts, (a) => a.orderId);
  const jobsBy = groupBy(x.jobs, (j) => j.orderId);
  const storedBy = groupBy(x.storedInputs, (s) => s.orderId);

  const counts: EffectCounts[] = refs.map((r) => {
    const charges = chargesBy.get(r.orderId) ?? [];
    return {
      orderId: r.orderId,
      charges: charges.length,
      successfulCharges: charges.filter((c) => c.status === "succeeded").length,
      orders: (ordersBy.get(r.orderId) ?? []).length,
      receipts: (receiptsBy.get(r.orderId) ?? []).length,
      attempts: (attemptsBy.get(r.orderId) ?? []).length,
    };
  });

  const okRefs = refs.filter((r) => r.paymentToken !== "tok_decline");
  const declinedRefs = refs.filter((r) => r.paymentToken === "tok_decline");
  const succeededFor = (orderId: string) => (chargesBy.get(orderId) ?? []).filter((c) => c.status === "succeeded");

  const evaluated: Invariant[] = [...new Set(x.expectedInvariants)];
  if (declinedRefs.length > 0 && !evaluated.includes("declined-has-no-effects")) evaluated.push("declined-has-no-effects");
  if (conflicts.length > 0 && !evaluated.includes("conflicting-reuse-rejected")) evaluated.push("conflicting-reuse-rejected");

  const results: InvariantResult[] = [];
  const proven: InvariantResult[] = [];
  /** `explained`: a submission without an answer is enough to explain this failure, so it is not proof of a defect. */
  const add = (invariant: Invariant, orderId: string | null, ok: boolean, expected: string, observed: string, explained = false): void => {
    const result = { invariant, orderId, ok, expected: clip(expected), observed: clip(observed) };
    results.push(result);
    if (!ok && !explained) proven.push(result);
  };

  // Without an answer the target may never have seen the order, or may still be working on it. That explains missing
  // effects. It never explains too many effects or wrong ones: those rows are proof whatever happened to the answer.
  const unanswered = x.submissions.filter((s) => s.status === "error");
  const affected = new Set(unanswered.map((s) => s.input.orderId));
  const conflicted = new Set(conflicts.map((c) => c.orderId));
  const arrivalUnknown = (r: OrderInput): boolean =>
    affected.has(r.orderId) && !x.submissions.some((s) => s.kind === "order" && s.status === "accepted" && sameInput(s.input, r));

  const hasRows = (orderId: string): boolean =>
    [storedBy, chargesBy, ordersBy, receiptsBy].some((by) => (by.get(orderId) ?? []).length > 0);

  const storedMismatch = (ref: OrderInput): string | null => {
    const rows = storedBy.get(ref.orderId) ?? [];
    if (rows.length === 0) return `no stored input row for ${ref.orderId}`;
    if (rows.length > 1) return `${rows.length} stored input rows for ${ref.orderId}`;
    const row = rows[0]!;
    const diffs = INPUT_FIELDS.filter((f) => row[f] !== ref[f]).map((f) => `${f} ${String(row[f])} != ${String(ref[f])}`);
    return diffs.length === 0 ? null : `stored input changed: ${diffs.join(", ")}`;
  };

  for (const invariant of evaluated) {
    switch (invariant) {
      case "one-charge-per-order":
        for (const r of okRefs) {
          const s = succeededFor(r.orderId);
          add(
            invariant,
            r.orderId,
            s.length === 1,
            "exactly 1 successful charge",
            `${plural(s.length, "successful charge")}: ${ids(s)}`,
            s.length === 0 && arrivalUnknown(r),
          );
        }
        break;
      case "one-order-per-order":
        for (const r of okRefs) {
          const o = ordersBy.get(r.orderId) ?? [];
          add(
            invariant,
            r.orderId,
            o.length === 1,
            "exactly 1 order row",
            `${plural(o.length, "order row")}: ${ids(o)}`,
            o.length === 0 && arrivalUnknown(r),
          );
        }
        break;
      case "one-receipt-per-order":
        for (const r of okRefs) {
          const rc = receiptsBy.get(r.orderId) ?? [];
          add(
            invariant,
            r.orderId,
            rc.length === 1,
            "exactly 1 receipt",
            `${plural(rc.length, "receipt")}: ${ids(rc)}`,
            rc.length === 0 && arrivalUnknown(r),
          );
        }
        break;
      case "effects-match-input":
        for (const r of okRefs) {
          const problems: string[] = [];
          const succeeded = succeededFor(r.orderId);
          const succeededIds = new Set(succeeded.map((c) => c.id));
          const diff = (row: { customerId: string; amountPaise: number; currency: string }): string[] => {
            const d: string[] = [];
            if (row.customerId !== r.customerId) d.push(`customerId ${row.customerId} != ${r.customerId}`);
            if (row.amountPaise !== r.amountPaise) d.push(`amountPaise ${row.amountPaise} != ${r.amountPaise}`);
            if (row.currency !== r.currency) d.push(`currency ${row.currency} != ${r.currency}`);
            return d;
          };
          for (const c of succeeded) {
            const d = diff(c);
            if (d.length > 0) problems.push(`charge ${c.id}: ${d.join(", ")}`);
          }
          for (const o of ordersBy.get(r.orderId) ?? []) {
            const d = diff(o);
            if (!succeededIds.has(o.chargeId)) d.push(`chargeId ${o.chargeId} is not a succeeded charge of this order`);
            if (d.length > 0) problems.push(`order ${o.id}: ${d.join(", ")}`);
          }
          for (const rc of receiptsBy.get(r.orderId) ?? []) {
            const d: string[] = [];
            if (rc.recipient !== r.recipient) d.push(`recipient ${rc.recipient} != ${r.recipient}`);
            if (rc.chargeId !== null && !succeededIds.has(rc.chargeId))
              d.push(`chargeId ${rc.chargeId} is not a succeeded charge of this order`);
            if (d.length > 0) problems.push(`receipt ${rc.id}: ${d.join(", ")}`);
          }
          const stored = storedMismatch(r);
          if (stored) problems.push(stored);
          add(
            invariant,
            r.orderId,
            problems.length === 0,
            `charge, order, receipt and stored input match ${r.customerId} ${r.amountPaise} ${r.currency} ${r.recipient}`,
            problems.length === 0 ? "all effects match the input" : problems.join("; "),
            // Nothing arrived at all, or a planned conflicting input arrived first and was rightly stored.
            arrivalUnknown(r) && (conflicted.has(r.orderId) || !hasRows(r.orderId)),
          );
        }
        break;
      case "no-orphan-effects": {
        const chargeIds = new Set(x.charges.map((c) => c.id));
        const orphans: string[] = [];
        for (const c of x.charges) {
          if (c.orderRef === null) orphans.push(`charge ${c.id} has no order reference`);
          else if (!refIds.has(c.orderRef)) orphans.push(`charge ${c.id} references unknown order ${c.orderRef}`);
        }
        for (const o of x.orders) {
          if (!refIds.has(o.orderId)) orphans.push(`order ${o.id} references unknown order ${o.orderId}`);
          else if (!chargeIds.has(o.chargeId)) orphans.push(`order ${o.id} references unknown charge ${o.chargeId}`);
        }
        for (const rc of x.receipts) {
          if (!refIds.has(rc.orderRef)) orphans.push(`receipt ${rc.id} references unknown order ${rc.orderRef}`);
        }
        add(
          invariant,
          null,
          orphans.length === 0,
          "no effect without a planned order",
          orphans.length === 0 ? "no orphan effects" : orphans.join("; "),
        );
        const referencedCharges = new Set(x.orders.map((o) => o.chargeId));
        for (const r of okRefs) {
          const unreferenced = succeededFor(r.orderId).filter((c) => !referencedCharges.has(c.id));
          add(
            invariant,
            r.orderId,
            unreferenced.length === 0,
            "every successful charge is referenced by an order",
            unreferenced.length === 0
              ? "every successful charge has an order"
              : `${plural(unreferenced.length, "successful charge")} with no order: ${ids(unreferenced)}`,
            unreferenced.length === 1 && arrivalUnknown(r),
          );
        }
        break;
      }
      case "jobs-terminal": {
        const terminal = (s: FinalJobState): boolean => s === "completed" || s === "failed" || s === "stalled";
        const accepted = new Set(x.submissions.filter((s) => s.status === "accepted" || s.status === "exists").map((s) => s.input.orderId));
        for (const r of refs) {
          const jobs = jobsBy.get(r.orderId) ?? [];
          const bad = jobs.filter((j) => !terminal(j.state));
          const states = jobs.map((j) => `${j.jobId}=${j.state}`).join(", ");
          let ok = bad.length === 0;
          let observed = jobs.length === 0 ? "no job rows" : states;
          if (jobs.length === 0 && accepted.has(r.orderId)) ok = false;
          else if (jobs.length === 0) observed = "no job rows (order was not accepted)";
          add(
            invariant,
            r.orderId,
            ok,
            "accepted order has at least one job and every job is completed, failed or stalled",
            observed,
            affected.has(r.orderId),
          );
        }
        const stray = x.jobs.filter((j) => !refIds.has(j.orderId));
        if (stray.length > 0) {
          add(invariant, null, false, "no jobs for unknown orders", stray.map((j) => `${j.jobId} for ${j.orderId}=${j.state}`).join(", "));
        }
        break;
      }
      case "declined-has-no-effects":
        for (const r of declinedRefs) {
          const s = succeededFor(r.orderId);
          const o = ordersBy.get(r.orderId) ?? [];
          const rc = receiptsBy.get(r.orderId) ?? [];
          const ok = s.length === 0 && o.length === 0 && rc.length === 0;
          add(
            invariant,
            r.orderId,
            ok,
            "0 successful charges, 0 orders, 0 receipts",
            `${plural(s.length, "successful charge")} (${ids(s)}), ${plural(o.length, "order")} (${ids(o)}), ${plural(rc.length, "receipt")} (${ids(rc)})`,
          );
        }
        break;
      case "conflicting-reuse-rejected":
        for (const c of conflicts) {
          const ref = refs.find((r) => r.orderId === c.orderId)!;
          const subs = x.submissions.filter((s) => sameInput(s.input, c));
          const accepted = subs.filter((s) => s.status !== "conflict");
          const stored = storedMismatch(ref);
          const problems: string[] = [];
          if (subs.length === 0) problems.push("no submission recorded for the conflicting input");
          if (accepted.length > 0)
            problems.push(`conflicting reuse got status ${accepted.map((s) => s.status).join(", ")} instead of conflict`);
          if (stored) problems.push(stored);
          add(
            invariant,
            c.orderId,
            problems.length === 0,
            "conflicting reuse rejected with status conflict and stored input unchanged",
            problems.length === 0 ? "rejected as conflict; stored input unchanged" : problems.join("; "),
            arrivalUnknown(ref) || (stored === null && subs.length > 0 && accepted.every((s) => s.status === "error")),
          );
        }
        break;
    }
  }

  const violated: Invariant[] = [];
  for (const r of results) if (!r.ok && !violated.includes(r.invariant)) violated.push(r.invariant);

  return { counts, expected: expectedCounts(x.inputs), results, violated, proven, unanswered };
}

export function decideVerdict(x: {
  report: InvariantReport;
  infraError: string | null;
  timedOut: boolean;
  timeoutMs: number;
  hook: Hook | null;
  interruptionsPlanned: number;
  interruptionsDone: number;
  unexpectedWorkerExit: string | null;
  /** The no-fault control: when it is affected, the case is blocked instead of inconclusive. */
  control?: boolean;
}): { verdict: "pass" | "fail" | "inconclusive" | "blocked"; reason: string } {
  const out = (verdict: "pass" | "fail" | "inconclusive" | "blocked", reason: string) => ({ verdict, reason: clip(reason, 1000) });
  if (x.infraError) return out("blocked", `infrastructure error: ${x.infraError}`);
  if (x.hook !== null && x.interruptionsDone === 0) return out("inconclusive", `scheduled hook ${x.hook} was never reached`);
  if (x.interruptionsDone < x.interruptionsPlanned) {
    return out("inconclusive", `only ${x.interruptionsDone} of ${x.interruptionsPlanned} planned interruptions happened`);
  }
  if (x.unexpectedWorkerExit) return out("inconclusive", `worker exited unexpectedly: ${x.unexpectedWorkerExit}`);
  if (x.timedOut) return out("inconclusive", `queue did not settle within ${x.timeoutMs} ms`);
  if (x.report.proven.length > 0) {
    const names = [...new Set(x.report.proven.map((r) => r.invariant))];
    const parts = names.map((inv) => {
      const first = x.report.proven.find((r) => r.invariant === inv);
      const where = first?.orderId ? ` (${first.orderId})` : "";
      return `${inv}${where}: ${first?.observed ?? "violated"}`;
    });
    return out("fail", `violated ${names.join(", ")} — ${parts.join(" | ")}`);
  }
  // No pass either: a duplicate delivery that never arrived has tested nothing.
  if (x.report.unanswered.length > 0) {
    const what = x.report.unanswered.map(
      (s) => `${s.kind} ${s.input.orderId} (${s.httpStatus === null ? "no HTTP answer" : `HTTP ${s.httpStatus}`})`,
    );
    return out(x.control ? "blocked" : "inconclusive", `submission not confirmed by the target: ${what.join(", ")}`);
  }
  return out("pass", `all ${x.report.results.length} invariant checks held across ${x.report.counts.length} orders`);
}
