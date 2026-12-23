// Builds the coordinator dependencies for the CLI: real packages or the labelled fixtures, plus the Omega app.
import { createEncoreOmega, parseModelSetting } from "@encore/agents";
import type { TargetManifestResolved } from "@encore/contracts";
import type { RunStore } from "@encore/state";
import { CapabilityError } from "./cli-args.ts";
import { envInt } from "./config.ts";
import { isUnavailable, loadRealDeps } from "./deps.ts";
import type { CoordinatorDeps, RealDeps } from "./deps.ts";
import { createDrillBarrier } from "./drill-barrier.ts";
import { ConfigError } from "./errors.ts";
import { createFixtureLab } from "./fixtures/fixture-lab.ts";
import { createFixturePrClient } from "./fixtures/fixture-pr.ts";
import { createFixtureGate, createFixtureRepair, createFixtureReport } from "./fixtures/fixture-repair.ts";
import { resolveManifestLocal } from "./manifest.ts";
import { createModelHooks } from "./model-hooks.ts";

export const DEFAULT_MODEL = "claude-code:claude-sonnet-5-5";
export const LAB_KINDS = ["real", "fixture"] as const;
export type LabKind = (typeof LAB_KINDS)[number];

export function modelSetting(env: NodeJS.ProcessEnv): string {
  const model = env.ENCORE_MODEL?.trim() || DEFAULT_MODEL;
  try {
    parseModelSetting(model);
  } catch (err) {
    throw new ConfigError(err instanceof Error ? err.message : String(err));
  }
  return model;
}

/** Manifest problems are configuration errors, whichever resolver found them. */
export function manifestResolver(
  resolve: (path: string) => TargetManifestResolved | Promise<TargetManifestResolved> = (p) => resolveManifestLocal(p),
): (path: string) => Promise<TargetManifestResolved> {
  return async (path) => {
    try {
      return await resolve(path);
    } catch (err) {
      if (err instanceof ConfigError) throw err;
      throw new ConfigError(`invalid manifest ${path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
}

export async function requireRealDeps(runsRoot: string, env: NodeJS.ProcessEnv): Promise<RealDeps> {
  const real = await loadRealDeps({ runsRoot, env });
  if (isUnavailable(real)) throw new CapabilityError(`${real.unavailable.detail}. ${real.unavailable.fix ?? ""}`.trim());
  return real;
}

export interface WiringOptions {
  lab: LabKind;
  model: string;
  timeoutS: number;
  runsRoot: string;
  env: NodeJS.ProcessEnv;
}

/** ENCORE_FIXTURE_PR=1: a fixture pull-request client (and a passing fixture gate, or nothing would reach publishing). */
const fixturePr = (env: NodeJS.ProcessEnv): boolean => env.ENCORE_FIXTURE_PR === "1";

/** The fixture PR client records into the run directory, which exists only once the run does. */
export function attachFixturePr(deps: CoordinatorDeps, runDir: string, env: NodeJS.ProcessEnv): void {
  if (deps.fixture && fixturePr(env)) deps.prClient = createFixturePrClient(runDir);
}

export async function buildDeps(opts: WiringOptions): Promise<CoordinatorDeps> {
  if (fixturePr(opts.env) && opts.lab !== "fixture") throw new ConfigError("ENCORE_FIXTURE_PR is only allowed with --lab fixture");
  const barrier = createDrillBarrier(opts.runsRoot, opts.env);
  // Load the lab first: an unavailable build must fail before anything is created.
  const real = opts.lab === "real" ? await requireRealDeps(opts.runsRoot, opts.env) : null;
  const hooks = createModelHooks();
  const omega = createEncoreOmega({
    model: opts.model,
    budget: hooks.budget,
    timeoutS: opts.timeoutS,
    env: opts.env,
    onEvent: hooks.onAgentEvent,
  });
  const common = { omega, modelHooks: hooks, labKind: opts.lab, ...(barrier ? { barrier } : {}) };
  if (real) {
    return {
      ...common,
      lab: real.lab,
      repair: real.repair,
      gate: real.gate,
      publish: real.publish,
      report: real.report,
      fixture: false,
      resolveManifest: manifestResolver(real.resolveManifest ?? undefined),
    };
  }
  const delayMs = envInt(opts.env, "ENCORE_FIXTURE_LAB_DELAY_MS");
  return {
    ...common,
    lab: createFixtureLab(delayMs === undefined ? {} : { delayMs }),
    repair: createFixtureRepair(),
    gate: createFixtureGate(fixturePr(opts.env) ? "passed" : "unverified"),
    report: createFixtureReport(),
    fixture: true,
    resolveManifest: manifestResolver(),
  };
}

/** Keep the lease alive while something slow runs outside the coordinator's own timers. */
export async function withHeartbeat<T>(store: RunStore, work: () => Promise<T>, everyMs = 4000): Promise<T> {
  const timer = setInterval(() => {
    try {
      store.lease.heartbeat();
    } catch {
      // lost to another controller: the next write fails with StaleWriterError
    }
  }, everyMs);
  try {
    return await work();
  } finally {
    clearInterval(timer);
  }
}
