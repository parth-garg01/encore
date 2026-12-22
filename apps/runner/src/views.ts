// Read-only views of a run, shared by the HTTP API and the CLI.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ApiRunResponse } from "@encore/contracts";
import { openRunStore } from "@encore/state";
import type { RunStore } from "@encore/state";
import { RunNotFoundError } from "./errors.ts";
import { resolveRunId } from "./paths.ts";

export function runExists(dir: string): boolean {
  return existsSync(join(dir, "state.sqlite"));
}

/** "latest" or a run ID -> an existing run, else RunNotFoundError. */
export function requireRun(arg: string, root: string): { runId: string; runDir: string } {
  const runId = resolveRunId(arg, root);
  const runDir = join(root, runId);
  if (!runExists(runDir)) throw new RunNotFoundError(`run ${runId} not found in ${root}`);
  return { runId, runDir };
}

export function withReadStore<T>(runDir: string, fn: (store: RunStore) => T): T {
  const store = openRunStore(runDir, { readOnly: true });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

export function runView(store: RunStore): ApiRunResponse {
  // Read first: the state below is then at least as new as lastSeq, so a client polling after it misses nothing.
  const lastSeq = store.events.lastSeq();
  const run = store.runs.get();
  if (!run) throw new RunNotFoundError("run has no run record");
  return {
    run,
    cases: store.cases.list(),
    findings: store.findings.list(),
    candidates: store.candidates.list(),
    capabilities: store.capabilities.list(),
    lastSeq,
  };
}
