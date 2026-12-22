// FIXTURE: real CLI child processes on the fixture lab for the recovery tests, never qualifying.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { openRunStore } from "@encore/state";
import type { RunStore } from "@encore/state";

const CLI = join(import.meta.dirname, "..", "..", "src", "cli.ts");

/** The parent environment without any ENCORE_ setting, then the policy model, a slow fixture lab and a temporary runs directory. */
export function environment(runsRoot: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) if (!name.startsWith("ENCORE_")) env[name] = value;
  return { ...env, ENCORE_RUNS_DIR: runsRoot, ENCORE_MODEL: "policy", ENCORE_FIXTURE_LAB_DELAY_MS: "400", ...extra };
}

export interface CliResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export interface RunningCli {
  proc: ChildProcess;
  done: Promise<CliResult>;
  isRunning(): boolean;
  stdout(): string;
}

export function startCli(args: string[], env: NodeJS.ProcessEnv): RunningCli {
  const proc = spawn(process.execPath, [CLI, ...args], { env, stdio: ["ignore", "pipe", "pipe"], timeout: 180_000 });
  let stdout = "";
  let stderr = "";
  let running = true;
  proc.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
  proc.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  const done = new Promise<CliResult>((resolve, reject) => {
    proc.on("error", reject);
    proc.on("close", (code, signal) => {
      running = false;
      resolve({ code, signal, stdout, stderr });
    });
  });
  return { proc, done, isRunning: () => running, stdout: () => stdout };
}

export const cli = (args: string[], env: NodeJS.ProcessEnv): Promise<CliResult> => startCli(args, env).done;

export interface BlockedRun {
  child: RunningCli;
  runId: string;
  runDir: string;
  barrier: Record<string, unknown>;
  kill(): Promise<CliResult>;
}

/** Start a fixture run and return once its controller is stopped, alive, at the drill barrier `point`. */
export async function startBlocked(runsRoot: string, point: string, extraArgs: string[] = []): Promise<BlockedRun> {
  const child = startCli(
    ["run", "--profile", "drill", "--seed", "7", "--lab", "fixture", "--json", ...extraArgs],
    environment(runsRoot, { ENCORE_DRILL_BARRIER: point }),
  );
  const kill = (): Promise<CliResult> => {
    child.proc.kill("SIGKILL");
    return child.done;
  };
  for (;;) {
    const running = child.isRunning();
    const line = child.stdout().split("\n");
    if (line.length > 1) {
      const { runId } = JSON.parse(line[0] ?? "") as { runId: string };
      const runDir = join(runsRoot, runId);
      const path = join(runDir, "drill-barrier.json");
      if (existsSync(path)) {
        return { child, runId, runDir, barrier: JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>, kill };
      }
    }
    if (!running) throw new Error(`the run ended before the ${point} barrier: ${(await child.done).stderr}`);
    // Waiting on the barrier file is the synchronisation; this is only the poll interval.
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export function readStore<T>(runDir: string, fn: (store: RunStore) => T): T {
  const store = openRunStore(runDir, { readOnly: true });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

/** `kind:revision:attempt` of every baseline execution the fixture lab recorded for one case. */
export function executions(runDir: string, caseId: string): string[] {
  const path = join(runDir, "cases", caseId, "executions.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const e = JSON.parse(line) as { kind: string; revision: string; attempt: number };
      return `${e.kind}:${e.revision}:${e.attempt}`;
    });
}

export function readJson<T = unknown>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}
