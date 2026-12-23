// `run`, `resume` and `lab up/down`.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Profile, newId } from "@encore/contracts";
import type { RunStore } from "@encore/state";
import { EXIT, integer, oneOf, print, printJson, text, warn } from "./cli-args.ts";
import type { Flags } from "./cli-args.ts";
import { buildRunConfig, parseDuration } from "./config.ts";
import { createRun, prepareResume } from "./coordinator.ts";
import type { Coordinator } from "./coordinator.ts";
import type { CoordinatorDeps } from "./deps.ts";
import { ConfigError, SourceMismatchError } from "./errors.ts";
import { createFixtureLab } from "./fixtures/fixture-lab.ts";
import { defaultManifestPath } from "./manifest.ts";
import { resolveRunId, runsRoot } from "./paths.ts";
import { requireRun, runExists, withReadStore } from "./views.ts";
import { LAB_KINDS, attachFixturePr, buildDeps, manifestResolver, modelSetting, requireRealDeps, withHeartbeat } from "./wiring.ts";
import type { LabKind } from "./wiring.ts";

const TARGETS = ["checkout"] as const;
const DEFAULT_SEED = 1;

/** The lab kind a run was started with, from runs/<id>/manifest.json. */
export function runLabKind(runDir: string): LabKind {
  try {
    const meta = JSON.parse(readFileSync(join(runDir, "manifest.json"), "utf8")) as { lab?: unknown };
    if (meta.lab === "fixture" || meta.lab === "real") return meta.lab;
  } catch {
    // reported below
  }
  throw new SourceMismatchError(`cannot tell which lab the run used: ${join(runDir, "manifest.json")} is missing or unreadable`);
}

/** Start the lab, run the lanes to completion and clean up this run's lab resources. */
async function drive(
  created: { runId: string; runDir: string; store: RunStore; coordinator: Coordinator },
  deps: CoordinatorDeps,
  json: boolean,
): Promise<number> {
  const { runId, runDir, store, coordinator } = created;
  attachFixturePr(deps, runDir, process.env);
  try {
    try {
      await withHeartbeat(store, () => deps.lab.up({ runId, manifest: coordinator.resolved }));
    } catch (err) {
      store.runs.update({ status: "failed" });
      coordinator.emit({
        actor: "controller",
        action: "run.failed",
        status: "failed",
        detail: { reason: `lab did not start: ${err instanceof Error ? err.message.slice(0, 400) : String(err)}` },
      });
      store.lease.release();
      throw err;
    }
    const summary = await coordinator.runToCompletion();
    if (json) printJson(summary);
    else {
      print(`status ${summary.status}`);
      print(`run directory ${summary.runDir}`);
    }
    return summary.status === "completed" ? EXIT.ok : EXIT.failure;
  } finally {
    try {
      await deps.lab.down({ runId });
    } catch (err) {
      warn(`warning: lab resources of ${runId} were not removed (${runDir}): ${err instanceof Error ? err.message : String(err)}`);
    }
    store.close();
  }
}

export async function runCommand(flags: Flags): Promise<number> {
  const env = process.env;
  const json = flags.has("json");
  const target = oneOf(flags, "target", TARGETS, "checkout");
  const profile = oneOf(flags, "profile", Profile.options, "smoke");
  const seed = integer(flags, "seed") ?? DEFAULT_SEED;
  const duration = text(flags, "duration");
  const durationMs = duration === undefined ? undefined : parseDuration(duration);
  const lab = oneOf(flags, "lab", LAB_KINDS, "real");
  const manifest = text(flags, "manifest");
  const manifestPath = manifest === undefined ? defaultManifestPath(target) : resolve(manifest);
  const maxRepairs = integer(flags, "max-repairs");
  const limits = maxRepairs === undefined ? {} : { limits: { maxRepairs } };
  const config = buildRunConfig(profile, { env, ...limits, ...(durationMs === undefined ? {} : { durationMs }) });
  const model = modelSetting(env);
  const root = runsRoot(env);

  if (flags.has("dry-run")) {
    const resolved = await manifestResolver()(manifestPath);
    const plan = {
      dryRun: true,
      target,
      profile,
      seed,
      lab,
      model,
      manifestPath: resolved.manifestPath,
      sourceSha: resolved.sourceSha,
      manifestDigest: resolved.digest,
      runsRoot: root,
      limits: config.limits,
    };
    if (json) printJson(plan);
    else {
      print("dry run: nothing is created");
      for (const [key, value] of Object.entries(plan).slice(1)) {
        print(`  ${key}: ${typeof value === "object" ? JSON.stringify(value) : value}`);
      }
    }
    return EXIT.ok;
  }

  const deps = await buildDeps({ lab, model, timeoutS: config.limits.modelCallTimeoutS, runsRoot: root, env });
  const created = await createRun({
    profile,
    seed,
    manifestPath,
    target,
    deps,
    runsRoot: root,
    env,
    ...limits,
    ...(durationMs === undefined ? {} : { durationMs }),
  });
  // Printed before any work so that a caller can follow or kill the run.
  if (json) printJson({ runId: created.runId });
  else print(`run ${created.runId}`);
  return drive(created, deps, json);
}

export async function resumeCommand(flags: Flags): Promise<number> {
  const env = process.env;
  const json = flags.has("json");
  const root = runsRoot(env);
  const { runId, runDir } = requireRun(text(flags, "run") ?? "", root);
  const run = withReadStore(runDir, (s) => s.runs.get());
  if (!run) throw new SourceMismatchError(`run ${runId} has no run record`);
  // The model recorded at start, not the current ENCORE_MODEL: `qualifying` was decided for that one.
  const deps = await buildDeps({
    lab: runLabKind(runDir),
    model: run.modelProfile,
    timeoutS: run.limits.modelCallTimeoutS,
    runsRoot: root,
    env,
  });
  const prepared = await prepareResume({ runId, deps, runsRoot: root, env });
  if (json) printJson({ runId });
  else print(`run ${runId}`);
  return drive(prepared, deps, json);
}

export async function labUpCommand(flags: Flags): Promise<number> {
  const env = process.env;
  const target = oneOf(flags, "target", TARGETS, "checkout");
  const manifest = text(flags, "manifest");
  const real = await requireRealDeps(runsRoot(env), env);
  const resolved = await manifestResolver(real.resolveManifest ?? undefined)(
    manifest === undefined ? defaultManifestPath(target) : resolve(manifest),
  );
  const runId = newId("run");
  const { services } = await real.lab.up({ runId, manifest: resolved });
  print(`lab up ${runId}`);
  for (const [name, value] of Object.entries(services)) print(`  ${name}: ${value}`);
  print(`stop it with: encore lab down --run ${runId}`);
  return EXIT.ok;
}

export async function labDownCommand(flags: Flags): Promise<number> {
  const env = process.env;
  const root = runsRoot(env);
  const arg = text(flags, "run");
  if (arg === undefined) throw new ConfigError("flag --run is required");
  // An ID printed by `lab up` has no run directory; its resources are labelled all the same.
  const runId = resolveRunId(arg, root);
  const runDir = join(root, runId);
  const kind = runExists(runDir) ? runLabKind(runDir) : "real";
  const lab = kind === "fixture" ? createFixtureLab() : (await requireRealDeps(root, env)).lab;
  const { removed } = await lab.down({ runId });
  print(`lab down ${runId}: removed ${removed.length === 0 ? "nothing" : removed.join(", ")}`);
  return EXIT.ok;
}
