import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import type { Capability } from "@encore/contracts";
import { agent, createOmega, createProviderFromModel } from "@future-agi/omega-core";
import type { ModelProvider, ToolDefinition } from "@future-agi/omega-core";
import { ROLE_INSTRUCTIONS } from "./prompts.ts";
import { createClaudeCodeProvider } from "./providers/claude-code.ts";
import type { SpawnLike } from "./providers/claude-code.ts";
import { createGuardedProvider } from "./providers/guarded.ts";
import type { GuardedProviderConfig } from "./providers/guarded.ts";
import type { AgentEvent, CallBudget } from "./types.ts";
import { ROLES } from "./types.ts";
import type { Role } from "./types.ts";

export type ModelSetting =
  | { kind: "claude-code"; model: string }
  /** `model` is the full vendor-prefixed spec (for example `anthropic:claude-sonnet-4-5`) that Omega resolves. */
  | { kind: "api"; model: string; envKey: string | null }
  | { kind: "policy" };

const API_KEYS: Record<string, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  google: "GEMINI_API_KEY",
  gemini: "GEMINI_API_KEY",
};

export function parseModelSetting(setting: string): ModelSetting {
  const s = setting.trim();
  if (s === "policy") return { kind: "policy" };
  const colon = s.indexOf(":");
  const vendor = colon > 0 ? s.slice(0, colon) : "";
  const model = colon > 0 ? s.slice(colon + 1) : "";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(vendor) || model.length === 0 || /\s/.test(model)) {
    throw new Error(
      `invalid model setting ${JSON.stringify(setting.slice(0, 80))}; use "policy", "claude-code:<model>" or "<vendor>:<model>"`,
    );
  }
  if (vendor === "claude-code") return { kind: "claude-code", model };
  return { kind: "api", model: s, envKey: API_KEYS[vendor] ?? null };
}

/** Provider the guarded layer wraps for API models (Omega resolves vendor, base URL and credentials). */
export function createApiProvider(model: string): ModelProvider {
  return createProviderFromModel(model);
}

function execOk(file: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout.trim());
    });
  });
}

function hasKey(env: NodeJS.ProcessEnv, key: string): boolean {
  const v = env[key];
  return typeof v === "string" && v.trim().length > 0;
}

const CLAUDE_FIX = "Install Claude Code and sign in by running `claude` once, or choose another model with --model.";

function findBinary(bin: string, env: NodeJS.ProcessEnv): boolean {
  const candidates = bin.includes("/")
    ? [bin]
    : (env.PATH ?? "")
        .split(delimiter)
        .filter(Boolean)
        .map((dir) => join(dir, bin));
  return candidates.some((c) => {
    try {
      accessSync(c, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

function capabilityFor(setting: ModelSetting, ok: boolean, detail: string): Capability {
  if (setting.kind === "policy") {
    return {
      name: "model",
      status: "degraded",
      detail: "Policy profile: role decisions are deterministic, not model-made. Runs are non-qualifying.",
      fix: "Use --model claude-code:<model> or <vendor>:<model> for a qualifying run.",
    };
  }
  if (ok) return { name: "model", status: "ready", detail: detail.slice(0, 500), fix: null };
  const fix =
    setting.kind === "claude-code"
      ? CLAUDE_FIX
      : `Set ${setting.envKey ?? "the provider credentials"} in the environment, or use --model policy.`;
  return { name: "model", status: "unavailable", detail: detail.slice(0, 500), fix };
}

/** Asynchronous doctor check: `claude --version` (10 s timeout) or API key presence. Never prints key values. */
export async function checkModelCapability(model: string, env: NodeJS.ProcessEnv = process.env, bin = "claude"): Promise<Capability> {
  const setting = parseModelSetting(model);
  if (setting.kind === "policy") return capabilityFor(setting, true, "");
  if (setting.kind === "claude-code") {
    try {
      const version = await execOk(bin, ["--version"], 10_000);
      return capabilityFor(setting, true, `claude CLI available (${version.split("\n")[0] ?? "unknown version"}); model ${setting.model}`);
    } catch (err) {
      const reason = err instanceof Error ? err.message.split("\n")[0] : String(err);
      return capabilityFor(setting, false, `claude CLI not usable: ${reason}`);
    }
  }
  if (setting.envKey === null)
    return capabilityFor(setting, true, `API model ${setting.model}; provider credentials are resolved by Omega and not checked here`);
  return hasKey(env, setting.envKey)
    ? capabilityFor(setting, true, `${setting.envKey} is set; model ${setting.model}`)
    : capabilityFor(setting, false, `${setting.envKey} is not set; model ${setting.model} cannot be called`);
}

export interface EncoreOmegaConfig {
  model: string;
  budget: CallBudget;
  timeoutS: number;
  env?: NodeJS.ProcessEnv;
  onEvent?: (event: AgentEvent) => void;
  tools?: ToolDefinition[];
  /** Replaces the model-backed provider (tests and scripted fixtures). Makes the result non-qualifying. */
  innerOverride?: ModelProvider;
  /** Transient-retry timing for the guarded provider (tests). Production uses the default backoff. */
  retry?: Pick<GuardedProviderConfig, "sleep" | "backoffMs">;
  /** Path or name of the claude binary. Defaults to `claude`. */
  claudeBin?: string;
  /** Injected spawn for the claude-code provider (tests). */
  spawn?: SpawnLike;
}

type OmegaApp = ReturnType<typeof createOmega>;
type OmegaAgent = ReturnType<typeof agent>;

export interface EncoreOmega {
  app: OmegaApp;
  runtime: OmegaApp["runtime"];
  agents: Record<Role, OmegaAgent>;
  providerId: string;
  modelProfile: string;
  /** True only for a real model that is available; false for policy, fixtures and unavailable models. */
  qualifying: boolean;
  capability: Capability;
}

export const GUARDED_PROVIDER_ID = "encore-guarded";

export function createEncoreOmega(config: EncoreOmegaConfig): EncoreOmega {
  const env = config.env ?? process.env;
  const setting = parseModelSetting(config.model);
  const timeoutMs = Math.max(1, Math.round(config.timeoutS * 1000));

  let inner: ModelProvider | null = null;
  let qualifying = false;
  let capability: Capability;

  if (config.innerOverride) {
    inner = config.innerOverride;
    capability = {
      name: "model",
      status: "degraded",
      detail: "Scripted model fixture in use; results are not qualifying.",
      fix: "Run with a real model for a qualifying run.",
    };
  } else if (setting.kind === "policy") {
    capability = capabilityFor(setting, true, "");
  } else if (setting.kind === "claude-code") {
    const bin = config.claudeBin ?? "claude";
    if (findBinary(bin, env)) {
      inner = createClaudeCodeProvider({
        id: "encore-claude-code",
        model: setting.model,
        timeoutMs,
        bin,
        env,
        ...(config.spawn ? { spawn: config.spawn } : {}),
      });
      qualifying = true;
      capability = capabilityFor(setting, true, `claude CLI found on PATH; model ${setting.model}`);
    } else {
      capability = capabilityFor(
        setting,
        false,
        `claude CLI "${bin}" was not found; role decisions fall back to the deterministic policy.`,
      );
    }
  } else if (setting.envKey !== null && !hasKey(env, setting.envKey)) {
    capability = capabilityFor(setting, false, `${setting.envKey} is not set; role decisions fall back to the deterministic policy.`);
  } else {
    try {
      inner = createApiProvider(setting.model);
      qualifying = true;
      capability = capabilityFor(setting, true, `API model ${setting.model}${setting.envKey ? `; ${setting.envKey} is set` : ""}`);
    } catch (err) {
      capability = capabilityFor(
        setting,
        false,
        `cannot create provider for ${setting.model}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const guarded = createGuardedProvider({
    id: GUARDED_PROVIDER_ID,
    inner,
    budget: config.budget,
    timeoutMs,
    ...(config.onEvent ? { onEvent: config.onEvent } : {}),
    ...config.retry,
  });

  const agents = Object.fromEntries(
    ROLES.map((role) => [
      role,
      agent({
        id: role,
        name: `Encore ${role[0]?.toUpperCase() ?? ""}${role.slice(1)}`,
        instructions: ROLE_INSTRUCTIONS[role],
        model: GUARDED_PROVIDER_ID,
        tools: [],
      }),
    ]),
  ) as Record<Role, OmegaAgent>;

  const app = createOmega({
    providers: [guarded],
    agents: ROLES.map((r) => agents[r]),
    ...(config.tools ? { tools: config.tools } : {}),
  });

  return {
    app,
    runtime: app.runtime,
    agents,
    providerId: GUARDED_PROVIDER_ID,
    modelProfile: config.model,
    qualifying,
    capability,
  };
}
