import type { Actor } from "@encore/contracts";
import type { AgentEvent, CallBudget } from "@encore/agents";
import type { EventInput, RunStore } from "@encore/state";

type Emit = (event: Omit<EventInput, "correlationId"> & { correlationId?: string }) => unknown;

/**
 * The Omega app is built before the run store exists, so its call budget and agent event listener are late-bound.
 * Pass `hooks.budget` and `hooks.onAgentEvent` to `createEncoreOmega` and `hooks` to the coordinator deps.
 */
export interface ModelHooks {
  budget: CallBudget;
  onAgentEvent: (event: AgentEvent) => void;
  /** Called by the coordinator once the run store is open. */
  bind(store: RunStore, limit: number, emit: Emit): void;
}

export function createModelHooks(): ModelHooks {
  let store: RunStore | null = null;
  let limit = 0;
  let emit: Emit | null = null;
  return {
    budget: {
      tryConsume(): boolean {
        return store ? store.counters.tryConsume("modelCalls", limit) : false;
      },
      remaining(): number {
        return store ? Math.max(0, limit - (store.counters.get().modelCalls ?? 0)) : 0;
      },
    },
    onAgentEvent(event: AgentEvent): void {
      emit?.({
        actor: event.role as Actor,
        action: event.kind,
        status: event.kind === "model.fallback" ? "failed" : "info",
        detail: { reason: event.reason, attempt: event.attempt ?? null },
      });
    },
    bind(s, l, e) {
      store = s;
      limit = l;
      emit = e;
    },
  };
}
