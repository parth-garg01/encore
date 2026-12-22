import { HOOK_DESCRIPTIONS, HOOKS } from "@encore/contracts";
import type { DeliveryPattern, ExaminerDecision, Hook, MaintainerDecision, RepairStrategy, ScoutDecision } from "@encore/contracts";
import { ExaminerContext, MaintainerContext, ScoutContext } from "./prompts.ts";
import type { Role, RoleDecision } from "./types.ts";

const PATTERNS: readonly DeliveryPattern[] = ["single", "duplicate-sequential", "duplicate-concurrent"];

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

/** H2 first when present, then the rest in manifest order. */
function hookOrder(hooks: readonly Hook[]): (Hook | null)[] {
  if (hooks.length === 0) return [null];
  const ordered = HOOKS.filter((h) => hooks.includes(h));
  const extra = hooks.filter((h) => !ordered.includes(h));
  const all = [...ordered, ...extra];
  return all.includes("H2") ? ["H2", ...all.filter((h) => h !== "H2")] : all;
}

export function policyScout(ctx: ScoutContext): ScoutDecision {
  const hooks = hookOrder(ctx.hooks);
  const count = (hook: Hook | null, pattern?: DeliveryPattern): number =>
    ctx.coverage.filter((c) => c.hook === hook && (pattern === undefined || c.deliveryPattern === pattern)).length;

  let hook: Hook | null = hooks[0] ?? null;
  let deliveryPattern: DeliveryPattern = "single";
  let repeat = true;
  outer: for (const h of hooks) {
    for (const p of PATTERNS) {
      if (count(h, p) === 0) {
        hook = h;
        deliveryPattern = p;
        repeat = false;
        break outer;
      }
    }
  }
  if (repeat) {
    // Everything is covered: repeat the least-covered hook (ties keep hook order), then its least-covered pattern.
    hook = hooks.reduce((best, h) => (count(h) < count(best) ? h : best), hooks[0] ?? null);
    deliveryPattern = PATTERNS.reduce((best, p) => (count(hook, p) < count(hook, best) ? p : best), PATTERNS[0] ?? "single");
  }
  const description = hook === null ? "no interruption hook" : `${hook}: ${HOOK_DESCRIPTIONS[hook]}`;
  const reason = repeat
    ? `Every hook and delivery pattern is already covered; justified repeat for reliability of ${description} with ${deliveryPattern} delivery.`
    : `Next uncovered combination: ${description} with ${deliveryPattern} delivery.`;
  return {
    hook,
    deliveryPattern,
    interruptions: 1,
    orderCount: 2,
    includeTwinOrder: true,
    includeDeclined: false,
    providerDelayMs: 0,
    reason: clip(reason, 600),
    sourceRefs: ctx.sourceRefs.slice(0, 3).map((s) => clip(s, 200)),
  };
}

export function policyExaminer(ctx: ExaminerContext): ExaminerDecision {
  const describe = (c: ExaminerContext["counts"][number]): string =>
    `${c.orderId}: ${c.charges} charge(s), ${c.orders} order(s), ${c.receipts} receipt(s)`;
  const passed = ctx.verdict === "pass";
  const duplicated = ctx.counts.filter((c) => c.charges > 1 || c.orders > 1 || c.receipts > 1);
  const deviating = ctx.counts.filter((c) => c.charges !== 1 || c.orders !== 1 || c.receipts !== 1);
  const culprits = passed ? [] : duplicated.length > 0 ? duplicated : deviating;
  const minimizeTo = culprits
    .map((c) => c.orderId)
    .filter((id) => /^[A-Za-z0-9_-]{1,64}$/.test(id))
    .slice(0, 5);

  const evidence = ctx.counts.length === 0 ? "no per-order counts were recorded" : ctx.counts.map(describe).join("; ");
  const summary = `Case ${ctx.caseId} (${ctx.hook ?? "no hook"}, ${ctx.deliveryPattern}) verdict ${ctx.verdict}. ${evidence}.`;
  const hookText = ctx.hook === null ? "no interruption hook" : HOOK_DESCRIPTIONS[ctx.hook];
  const suspectedCause = passed
    ? ""
    : `Violated ${ctx.violated.length > 0 ? ctx.violated.join(", ") : "invariants"} after interruption at ${ctx.hook ?? "no hook"} (${hookText}).`;
  const impacts = culprits.slice(0, 2).map((c) => {
    if (c.charges > 1) return `Order ${c.orderId} charged ${c.charges} times`;
    if (c.orders > 1) return `Order ${c.orderId} stored ${c.orders} times`;
    if (c.receipts > 1) return `Order ${c.orderId} received ${c.receipts} receipts`;
    return `Order ${c.orderId} has ${c.charges} charge(s), ${c.orders} order(s), ${c.receipts} receipt(s)`;
  });
  const businessImpact = passed
    ? "No customer-visible effect observed."
    : impacts.length > 0
      ? impacts.join("; ")
      : "Customer-visible effect not determined.";
  return {
    summary: clip(summary, 800),
    minimizeTo,
    suspectedCause: clip(suspectedCause, 600),
    businessImpact: clip(businessImpact, 400),
  };
}

const STRATEGY_HINTS: Record<Exclude<RepairStrategy, "needs-human">, RegExp> = {
  "provider-idempotency-key": /provider|charge|payment|idempot/i,
  "order-unique-constraint": /order|schema|migrat|db|store/i,
  "receipt-dedup-key": /receipt|email|notif/i,
  "reconcile-uncertain-charge": /charge|worker|job|payment|provider/i,
};

function strategyFor(ctx: MaintainerContext): RepairStrategy {
  if (ctx.violated.includes("one-charge-per-order")) return ctx.hook === "H1" ? "reconcile-uncertain-charge" : "provider-idempotency-key";
  if (ctx.violated.includes("one-order-per-order")) return "order-unique-constraint";
  if (ctx.violated.includes("one-receipt-per-order")) return "receipt-dedup-key";
  return "needs-human";
}

export function policyMaintainer(ctx: MaintainerContext): MaintainerDecision {
  const strategy = strategyFor(ctx);
  const valid = ctx.editablePaths.filter((p) => /^[A-Za-z0-9_./-]{1,200}$/.test(p));
  let filesToTouch: string[] = [];
  if (strategy !== "needs-human") {
    const hint = STRATEGY_HINTS[strategy];
    const preferred = valid.filter((p) => hint.test(p));
    filesToTouch = (preferred.length > 0 ? preferred : valid).slice(0, 3);
  }
  const retry =
    ctx.previousAttempts.length > 0
      ? ` Earlier attempts failed (${ctx.previousAttempts.map((a) => `#${a.attempt}`).join(", ")}); this strategy narrows the change.`
      : "";
  const rationale =
    strategy === "needs-human"
      ? `No automatic strategy covers the violated invariants (${ctx.violated.join(", ") || "none listed"}); a person should review finding ${ctx.findingId}.`
      : `Finding ${ctx.findingId} violates ${ctx.violated.join(", ")}${ctx.hook ? ` at ${ctx.hook}` : ""}; strategy ${strategy} is the narrowest fix.${retry}`;
  return {
    strategy,
    rationale: clip(rationale, 800),
    filesToTouch,
    regressionTestIdea: clip(
      strategy === "needs-human"
        ? ""
        : `Replay the ${ctx.hook ?? "interrupted"} case for fingerprint ${ctx.fingerprint.slice(0, 40)} and assert the violated invariants hold.`,
      600,
    ),
    risks: ctx.previousAttempts.slice(-3).map((a) => clip(`Attempt ${a.attempt} failed: ${a.failure}`, 300)),
  };
}

/** Deterministic decision for a role from its raw context (validated first). */
export function policyDecide<R extends Role>(role: R, context: object): RoleDecision<R> {
  switch (role) {
    case "scout":
      return policyScout(ScoutContext.parse(context)) as RoleDecision<R>;
    case "examiner":
      return policyExaminer(ExaminerContext.parse(context)) as RoleDecision<R>;
    case "maintainer":
      return policyMaintainer(MaintainerContext.parse(context)) as RoleDecision<R>;
    default:
      throw new Error(`unknown role: ${String(role)}`);
  }
}
