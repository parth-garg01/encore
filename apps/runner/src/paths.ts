import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { CaseId, RunId } from "@encore/contracts";
import { listRunDirs } from "@encore/state";
import { RunNotFoundError } from "./errors.ts";

let cachedRoot: string | null = null;

/** Walk up from this file to the directory whose package.json is named "encore". */
export function repoRoot(): string {
  if (cachedRoot) return cachedRoot;
  let dir = import.meta.dirname;
  for (;;) {
    const pkg = join(dir, "package.json");
    if (existsSync(pkg)) {
      try {
        if ((JSON.parse(readFileSync(pkg, "utf8")) as { name?: unknown }).name === "encore") return (cachedRoot = dir);
      } catch {
        // keep walking
      }
    }
    const parent = dirname(dir);
    if (parent === dir) throw new Error("cannot find the encore repository root");
    dir = parent;
  }
}

export function runsRoot(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.ENCORE_RUNS_DIR;
  return configured && configured.trim() !== "" ? resolve(configured) : join(repoRoot(), "runs");
}

export function checkRunId(id: string): string {
  const parsed = RunId.safeParse(id);
  if (!parsed.success) throw new RunNotFoundError(`invalid run id ${JSON.stringify(id.slice(0, 64))}`);
  return parsed.data;
}

export function checkCaseId(id: string): string {
  const parsed = CaseId.safeParse(id);
  if (!parsed.success) throw new RunNotFoundError(`invalid case id ${JSON.stringify(id.slice(0, 64))}`);
  return parsed.data;
}

/** "latest" is the newest run directory that holds a state database. */
export function resolveRunId(arg: string, root: string = runsRoot()): string {
  if (arg === "latest") {
    const dirs = listRunDirs(root);
    const last = dirs[dirs.length - 1];
    if (!last) throw new RunNotFoundError(`no runs found in ${root}`);
    return basename(last);
  }
  return checkRunId(arg);
}

export function runDir(runId: string, root: string = runsRoot()): string {
  return join(root, checkRunId(runId));
}
