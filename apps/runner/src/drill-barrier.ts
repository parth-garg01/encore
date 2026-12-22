// Drill and test only: stop the controller at an exact point so that it can be killed there (PRD 7).
import { join } from "node:path";
import { writeFileAtomic } from "@encore/state";
import { envInt } from "./config.ts";
import type { CoordinatorDeps, DrillPoint } from "./deps.ts";
import { ConfigError } from "./errors.ts";
import { checkRunId } from "./paths.ts";

export const DRILL_POINTS = [
  "case-active",
  "checkpoint",
  "repair-complete",
  "report",
  "pr-create",
] as const satisfies readonly DrillPoint[];
export const BARRIER_FILE = "drill-barrier.json";
const DEFAULT_WAIT_MS = 120_000;

/**
 * The barrier named by ENCORE_DRILL_BARRIER, or undefined when unset. It records `{point, pid, at, ...}` in the run directory
 * and then blocks the whole process synchronously: no timer, lane or write can run while the controller waits to be killed.
 */
export function createDrillBarrier(runsRoot: string, env: NodeJS.ProcessEnv): CoordinatorDeps["barrier"] {
  const wanted = env.ENCORE_DRILL_BARRIER;
  if (wanted === undefined || wanted === "") return undefined;
  if (!(DRILL_POINTS as readonly string[]).includes(wanted)) {
    throw new ConfigError(`ENCORE_DRILL_BARRIER must be one of ${DRILL_POINTS.join(", ")}`);
  }
  const waitMs = envInt(env, "ENCORE_DRILL_BARRIER_MS") ?? DEFAULT_WAIT_MS;
  return (point, info) => {
    const runId = checkRunId(String(info.runId));
    const record = { ...info, point, pid: process.pid, at: new Date().toISOString() };
    writeFileAtomic(join(runsRoot, runId, BARRIER_FILE), `${JSON.stringify(record)}\n`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
  };
}
