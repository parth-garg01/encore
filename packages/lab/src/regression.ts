import { spawn } from "node:child_process";
import { realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { redact } from "@encore/contracts";

export type RegressionFailureKind = "assertion" | "compile" | "timeout" | "other";

export interface RegressionResult {
  passed: boolean;
  failureKind: RegressionFailureKind | null;
  output: string;
  exitCode: number | null;
  durationMs: number;
}

const DEFAULT_TIMEOUT_MS = 240_000;
const MAX_OUTPUT_BYTES = 200 * 1024;

const COMPILE_PATTERNS: RegExp[] = [
  /SyntaxError/,
  /ERR_MODULE_NOT_FOUND/,
  /ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX/,
  /ERR_INVALID_TYPESCRIPT_SYNTAX/,
  /Cannot find module/,
  /does not provide an export named/,
];
const ASSERTION_PATTERNS: RegExp[] = [/AssertionError/, /ERR_ASSERTION/];

/** Why a failed test run failed. Compile patterns win: a broken import can also print an assertion-looking trace. */
export function classifyFailure(output: string): RegressionFailureKind {
  if (COMPILE_PATTERNS.some((re) => re.test(output))) return "compile";
  if (ASSERTION_PATTERNS.some((re) => re.test(output))) return "assertion";
  return "other";
}

/** Throws for a path a caller must never pass: absolute, `..`, not a `.test.ts` file, missing, or escaping through a symlink. */
async function assertTestFile(sourceDir: string, relPath: string): Promise<void> {
  if (typeof relPath !== "string" || relPath === "") throw new Error("regression test path must be a non-empty string");
  if (isAbsolute(relPath)) throw new Error(`regression test path must be relative: ${relPath}`);
  if (relPath.split(/[\\/]/).includes("..")) throw new Error(`regression test path must not contain "..": ${relPath}`);
  if (!relPath.endsWith(".test.ts")) throw new Error(`regression test path must end in .test.ts: ${relPath}`);

  let root: string;
  let file: string;
  try {
    root = await realpath(sourceDir);
    file = await realpath(join(sourceDir, relPath));
  } catch {
    throw new Error(`regression test file does not exist: ${relPath}`);
  }
  const rel = relative(root, file);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`regression test path escapes the source directory: ${relPath}`);
  }
}

function childEnv(extra: Record<string, string> | undefined): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of ["PATH", "HOME", "TMPDIR", "LANG", "ENCORE_TEST_PG_URL", "ENCORE_TEST_REDIS_URL", "ENCORE_REDIS_BIN", "ENCORE_PG_BIN"]) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  return { ...env, ...(extra ?? {}) };
}

/** Runs one `.test.ts` file under `node --test` in `sourceDir` with a minimal environment and a hard timeout. */
export async function runRegressionTest(
  sourceDir: string,
  relPath: string,
  opts: { timeoutMs?: number; env?: Record<string, string> } = {},
): Promise<RegressionResult> {
  await assertTestFile(sourceDir, relPath);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const started = performance.now();

  return new Promise<RegressionResult>((resolvePromise) => {
    const child = spawn(process.execPath, ["--test", "--test-reporter=spec", relPath], {
      cwd: sourceDir,
      env: childEnv(opts.env),
      stdio: ["ignore", "pipe", "pipe"],
      // Own process group: `node --test` runs each file in a subprocess that a plain kill of the parent would orphan.
      detached: true,
    });

    let chunks: Buffer[] = [];
    let size = 0;
    const collect = (b: Buffer): void => {
      chunks.push(b);
      size += b.length;
      // Keep the tail: the verdict and the failure detail print last.
      while (size > MAX_OUTPUT_BYTES && chunks.length > 1) size -= chunks.shift()!.length;
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);

    let timedOut = false;
    let settled = false;
    let graceTimer: NodeJS.Timeout | undefined;

    /** SIGKILL the whole process group, then the child itself. Either may already be gone. */
    const killTree = (): void => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // group already gone
        }
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // child already gone
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
      // `close` waits for every holder of the output pipes; never let a stray one keep the promise pending.
      graceTimer = setTimeout(() => finish(null, `\ntest run exceeded ${timeoutMs} ms and was killed\n`), 5000);
    }, timeoutMs);

    const finish = (exitCode: number | null, extra: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      // Reap anything the test left running in the group (a no-op when it is empty).
      killTree();
      child.stdout.destroy();
      child.stderr.destroy();
      let all = Buffer.concat(chunks);
      if (all.length > MAX_OUTPUT_BYTES) all = all.subarray(all.length - MAX_OUTPUT_BYTES);
      chunks = [];
      const output = redact(`${all.toString("utf8")}${extra}`);
      const passed = !timedOut && exitCode === 0;
      const failureKind: RegressionFailureKind | null = passed ? null : timedOut ? "timeout" : classifyFailure(output);
      resolvePromise({ passed, failureKind, output, exitCode, durationMs: Math.round(performance.now() - started) });
    };

    child.once("error", (err) => finish(null, `\nfailed to start test process: ${err.message}\n`));
    child.once("close", (code) => finish(code, timedOut ? `\ntest run exceeded ${timeoutMs} ms and was killed\n` : ""));
  });
}
