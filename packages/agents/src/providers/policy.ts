import type { ModelProvider, ModelRequest } from "@future-agi/omega-core";
import { canonicalJson } from "@encore/contracts";
import { policyDecide } from "../policy.ts";
import { readContext } from "../prompts.ts";
import { isRole } from "../types.ts";
import { userPrompt } from "./messages.ts";

/** Deterministic provider: answers every role call with the policy decision for its context. No model involved. */
export function createPolicyProvider(id = "encore-policy"): ModelProvider {
  return {
    id,
    supports: ["text"],
    async generate(request: ModelRequest) {
      const role = request.agent.id;
      if (!isRole(role)) throw new Error(`policy provider: unknown role ${JSON.stringify(role)}`);
      const decision = policyDecide(role, readContext(userPrompt(request.messages)));
      return { content: canonicalJson(decision) };
    },
  };
}
