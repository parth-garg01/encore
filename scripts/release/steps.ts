// Runs release checks one after the other. A step that cannot run is `blocked`; it is never counted as a pass.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type Status = "passed" | "failed" | "blocked";

export interface Outcome {
  status: Status;
  detail: string;
  /** What to do about it; only for a blocked step. */
  fix?: string;
}

export interface Row extends Outcome {
  name: string;
  durationMs: number;
}

export interface Step {
  name: string;
  /** Everything that is missing. A step with an entry here is not started. */
  missing: { detail: string; fix: string }[];
  run: () => Promise<Outcome>;
}

export interface Command {
  bin: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
}

/** Runs a command with its output shown. The detail is null when it exits with code 0. */
export function runCommand(c: Command): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn(c.bin, c.args, { cwd: c.cwd, env: c.env ?? process.env, stdio: ["ignore", "inherit", "inherit"] });
    child.once("error", (err) => resolve(`could not start ${c.bin}: ${err.message}`));
    child.once("close", (code, signal) => resolve(code === 0 ? null : signal ? `stopped by ${signal}` : `exit code ${code}`));
  });
}

export async function commandOutcome(c: Command): Promise<Outcome> {
  const problem = await runCommand(c);
  return problem === null ? { status: "passed", detail: "" } : { status: "failed", detail: problem };
}

interface TestCounts {
  numPassedTests: number;
  numFailedTests: number;
  numPendingTests: number;
}

/**
 * Runs vitest with an extra JSON report, because vitest also exits with 0 when every test was skipped.
 * With `allowSkips` false, one skipped test already means that the required check did not run.
 */
export async function vitestOutcome(c: Command, opts: { allowSkips: boolean }): Promise<Outcome> {
  const dir = mkdtempSync(join(tmpdir(), "encore-verify-"));
  try {
    const file = join(dir, "result.json");
    const problem = await runCommand({
      ...c,
      args: [...c.args, "--reporter=default", "--reporter=json", `--outputFile.json=${file}`],
    });
    let counts: TestCounts | null = null;
    try {
      counts = JSON.parse(readFileSync(file, "utf8")) as TestCounts;
    } catch {
      // vitest did not get far enough to write a report
    }
    const text = counts ? `${counts.numPassedTests} passed, ${counts.numFailedTests} failed, ${counts.numPendingTests} skipped` : "";
    if (problem !== null) return { status: "failed", detail: [problem, text].filter(Boolean).join("; ") };
    if (counts === null) return { status: "failed", detail: "vitest wrote no result file" };
    if (counts.numFailedTests > 0) return { status: "failed", detail: text };
    if (counts.numPassedTests === 0 || (!opts.allowSkips && counts.numPendingTests > 0))
      return { status: "blocked", detail: `${text}: the required test did not run`, fix: "See the skip reason in the output above." };
    return { status: "passed", detail: text };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const blockedOutcome = (missing: Step["missing"]): Outcome => ({
  status: "blocked",
  detail: missing.map((m) => m.detail).join("; "),
  fix: missing.map((m) => m.fix).join(" "),
});

/** One step at a time. A failure does not stop the later steps, so that one run shows every problem. */
export async function runSteps(steps: readonly Step[], log: (line: string) => void): Promise<Row[]> {
  const rows: Row[] = [];
  for (const step of steps) {
    const start = performance.now();
    let outcome: Outcome;
    if (step.missing.length > 0) outcome = blockedOutcome(step.missing);
    else {
      log(`\n== ${step.name}`);
      try {
        outcome = await step.run();
      } catch (err) {
        outcome = { status: "failed", detail: err instanceof Error ? err.message : String(err) };
      }
    }
    rows.push({ name: step.name, durationMs: performance.now() - start, ...outcome });
  }
  return rows;
}

export function formatTable(rows: readonly Row[]): string {
  const width = Math.max(4, ...rows.map((r) => r.name.length));
  return [
    `${"STEP".padEnd(width)}  STATUS   TIME     DETAIL`,
    ...rows.flatMap((r) => [
      `${r.name.padEnd(width)}  ${r.status.toUpperCase().padEnd(7)}  ${`${(r.durationMs / 1000).toFixed(1)}s`.padEnd(7)}  ${r.detail}`.trimEnd(),
      ...(r.fix ? [`${" ".repeat(width)}  Fix: ${r.fix}`] : []),
    ]),
  ].join("\n");
}

/** 0 only when every step passed; 1 when a step failed; 2 when none failed but at least one is blocked. */
export function exitCode(rows: readonly Row[]): 0 | 1 | 2 {
  if (rows.some((r) => r.status === "failed")) return 1;
  return rows.length === 0 || rows.some((r) => r.status === "blocked") ? 2 : 0;
}

export function summary(name: string, rows: readonly Row[]): string {
  const count = (s: Status): number => rows.filter((r) => r.status === s).length;
  const result = ["PASSED", "FAILED", "BLOCKED"][exitCode(rows)];
  return `${name}: ${result} (${count("passed")} passed, ${count("failed")} failed, ${count("blocked")} blocked)`;
}
