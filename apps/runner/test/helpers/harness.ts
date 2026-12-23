// FIXTURE: development/test only, never qualifying.
import type { GateStatus, RepairRequest } from "@encore/contracts";
import { createEncoreOmega } from "@encore/agents";
import type { ModelProvider } from "@future-agi/omega-core";
import { createModelHooks } from "../../src/model-hooks.ts";
import type { CoordinatorDeps } from "../../src/deps.ts";
import { createFixtureLab } from "../../src/fixtures/fixture-lab.ts";
import type { FixtureLab, FixtureLabOptions } from "../../src/fixtures/fixture-lab.ts";
import { createFixtureGate, createFixtureRepair, createFixtureReport } from "../../src/fixtures/fixture-repair.ts";

export interface HarnessOptions {
  lab?: FixtureLabOptions;
  /** null: no repair capability. */
  repair?: boolean;
  failFirstAttempt?: boolean;
  gate?: GateStatus;
  report?: boolean;
  scripted?: ModelProvider;
  /**
   * Test-only: start the run as a real-model, real-lab run would (qualifying=true). The model and lab stay fixtures;
   * no production code path can do this.
   */
  startQualifying?: boolean;
  timeoutS?: number;
  toolHook?: CoordinatorDeps["toolHook"];
}

export interface Harness {
  deps: CoordinatorDeps;
  lab: FixtureLab;
  repairCalls: RepairRequest[];
}

export function makeHarness(opts: HarnessOptions = {}): Harness {
  const hooks = createModelHooks();
  const omega = createEncoreOmega({
    model: "policy",
    budget: hooks.budget,
    timeoutS: opts.timeoutS ?? 5,
    env: {},
    onEvent: hooks.onAgentEvent,
    // Scripted providers fail some roles on purpose; tests must not wait out the production backoff (D-025).
    retry: { backoffMs: () => 0 },
    ...(opts.scripted ? { innerOverride: opts.scripted } : {}),
  });
  const lab = createFixtureLab({ delayMs: 5, ...opts.lab });
  const repairCalls: RepairRequest[] = [];
  const inner = createFixtureRepair({ failFirstAttempt: opts.failFirstAttempt === true });
  const deps: CoordinatorDeps = {
    lab,
    repair:
      opts.repair === false
        ? null
        : async (req) => {
            repairCalls.push(req);
            return inner(req);
          },
    gate: createFixtureGate(opts.gate ?? "unverified"),
    report: opts.report === false ? null : createFixtureReport(),
    omega: opts.startQualifying ? { ...omega, qualifying: true } : omega,
    fixture: opts.startQualifying !== true,
    modelHooks: hooks,
    ...(opts.toolHook ? { toolHook: opts.toolHook } : {}),
  };
  return { deps, lab, repairCalls };
}

/** A scripted model: answers every Scout call with `decision`; other roles fail so the guarded layer falls back to policy. */
export function scriptedScout(decision: Record<string, unknown>, calls: string[] = []): ModelProvider {
  return {
    id: "scripted-fixture",
    supports: ["text"],
    async generate(request) {
      const role = request.agent?.id ?? "unknown";
      calls.push(role);
      if (role !== "scout") throw new Error(`scripted fixture does not answer ${role}`);
      return { content: JSON.stringify(decision) };
    },
  };
}

export const H2_SINGLE = {
  hook: "H2",
  deliveryPattern: "single",
  interruptions: 1,
  orderCount: 2,
  includeTwinOrder: true,
  includeDeclined: false,
  providerDelayMs: 0,
  reason: "scripted fixture decision",
  sourceRefs: [],
};
