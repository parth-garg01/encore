import { RunLimits } from "@encore/contracts";
import type { Profile } from "@encore/contracts";
import { ConfigError } from "./errors.ts";

export interface ProfileSpec {
  maxCases: number;
  durationMs?: number;
  batchIntervalMs?: number;
  casesPerBatch?: number;
}

export const DEFAULT_OVERNIGHT_MS = (6 * 60 + 15) * 60_000;

export const PROFILES: Record<Profile, ProfileSpec> = {
  smoke: { maxCases: 3 },
  drill: { maxCases: 4 },
  standard: { maxCases: 8 },
  overnight: { maxCases: 10_000, durationMs: DEFAULT_OVERNIGHT_MS, batchIntervalMs: 600_000, casesPerBatch: 2 },
};

/** "6h15m" -> milliseconds. Units h, m and s in that order; anything else is rejected. */
export function parseDuration(text: string): number {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(text.trim());
  if (!m || text.trim() === "")
    throw new ConfigError(`invalid duration ${JSON.stringify(text.slice(0, 40))}; use for example 6h15m, 90m or 30s`);
  const ms = (Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0)) * 1000;
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new ConfigError(`invalid duration ${JSON.stringify(text.slice(0, 40))}`);
  return ms;
}

/** Positive integer from the environment, or undefined when unset, zero or malformed. */
export function envInt(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

export interface RunConfig {
  limits: RunLimits;
  healthIntervalMs: number;
  batchIntervalMs: number;
  casesPerBatch: number;
  drainGraceMs: number;
  leaseTtlMs: number;
}

export interface ConfigOptions {
  env?: NodeJS.ProcessEnv;
  durationMs?: number;
  limits?: Partial<RunLimits>;
  leaseTtlMs?: number;
}

export function buildRunConfig(profile: Profile, opts: ConfigOptions = {}): RunConfig {
  const env = opts.env ?? process.env;
  const spec = PROFILES[profile];
  const overnight = profile === "overnight";
  const batchIntervalMs = overnight ? (envInt(env, "ENCORE_BATCH_INTERVAL_MS") ?? spec.batchIntervalMs ?? 600_000) : undefined;
  const durationMs = opts.durationMs ?? (overnight ? spec.durationMs : undefined);
  const base = {
    maxCases: spec.maxCases,
    maxWaitingCases: envInt(env, "ENCORE_MAX_WAITING_CASES") ?? 8,
    maxActiveLabs: Math.min(2, envInt(env, "ENCORE_MAX_ACTIVE_LABS") ?? 2),
    modelCallBudget: envInt(env, "ENCORE_MODEL_CALL_BUDGET") ?? 150,
    modelCallTimeoutS: envInt(env, "ENCORE_MODEL_CALL_TIMEOUT_S") ?? 120,
    maxRepairAttempts: 2,
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(batchIntervalMs === undefined ? {} : { batchIntervalMs }),
  };
  const parsed = RunLimits.safeParse({ ...base, ...opts.limits });
  if (!parsed.success) throw new ConfigError(`invalid run limits: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
  return {
    limits: parsed.data,
    healthIntervalMs: envInt(env, "ENCORE_HEALTH_INTERVAL_MS") ?? 60_000,
    batchIntervalMs: parsed.data.batchIntervalMs ?? 600_000,
    casesPerBatch: spec.casesPerBatch ?? 2,
    drainGraceMs: envInt(env, "ENCORE_DRAIN_GRACE_MS") ?? 15 * 60_000,
    leaseTtlMs: opts.leaseTtlMs ?? 15_000,
  };
}

/** Rebuild the config of an existing run from its persisted limits (resume). */
export function configFromLimits(limits: RunLimits, opts: Pick<ConfigOptions, "env" | "leaseTtlMs"> = {}): RunConfig {
  const env = opts.env ?? process.env;
  return {
    limits,
    healthIntervalMs: envInt(env, "ENCORE_HEALTH_INTERVAL_MS") ?? 60_000,
    batchIntervalMs: limits.batchIntervalMs ?? 600_000,
    casesPerBatch: PROFILES.overnight.casesPerBatch ?? 2,
    drainGraceMs: envInt(env, "ENCORE_DRAIN_GRACE_MS") ?? 15 * 60_000,
    leaseTtlMs: opts.leaseTtlMs ?? 15_000,
  };
}
