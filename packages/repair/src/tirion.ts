import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { plainText, sanitizeDetail } from "@encore/contracts";

export type TirionClass = "success" | "connection-lost" | "timeout" | "malformed" | "refusal" | "failed" | "bad-command" | "spawn-error";

export interface TirionRun {
  bin: string;
  args: string[];
  exitCode: number | null;
  signal: string | null;
  classification: TirionClass;
  outcome: string | null;
  exitClassification: string | null;
  sessionId: string | null;
  durationMs: number;
  usage: Record<string, unknown> | null;
  /** plainText(final_text, 4000), redacted; "" if none. */
  summary: string;
  /** plainText(error, 1000). */
  error: string | null;
  /** Parsed JSON restricted to the known fields, or null. */
  raw: unknown;
}

const MAX_CAPTURE = 4 * 1024 * 1024;
const KILL_ESCALATION_MS = 5000;
const SUCCESS_STATUSES = new Set(["success", "completed", "ok"]);
/** Publishing credentials never reach the editor. */
const STRIPPED_ENV = ["SONAR_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "ENCORE_GITHUB_TOKEN"] as const;

export function defaultTirionBin(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.ENCORE_TIRION_BIN;
  if (configured && configured.trim() !== "") {
    const v = configured.trim();
    if (v === "~") return os.homedir();
    return v.startsWith("~/") ? path.join(os.homedir(), v.slice(2)) : v;
  }
  return path.join(os.homedir(), ".local", "bin", "tirion");
}

export function tirionArgs(opts: { promptFile: string; timeoutS: number; cwd: string }): string[] {
  return [
    "--prompt",
    `@${opts.promptFile}`,
    "--format",
    "result-json",
    "--timeout",
    String(opts.timeoutS),
    "--prompt-permission-mode",
    "fail-on-ask",
    "--mode",
    "build",
    "--access",
    "workspace",
    "--no-subagents",
    "-C",
    opts.cwd,
  ];
}

export function tirionEnv(base: NodeJS.ProcessEnv, model?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const k of STRIPPED_ENV) delete env[k];
  env.TIRION_BUILD_PROVIDER_PROFILE = "claude_code";
  env.TIRION_BUILD_BASE_MODEL = model ?? base.TIRION_BUILD_BASE_MODEL ?? "claude-sonnet-5-5";
  return env;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function errorText(v: unknown): string | null {
  if (typeof v === "string") return v;
  if (isRecord(v)) return str(v.message) ?? str(v.error) ?? JSON.stringify(v);
  return null;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text.trim());
    return isRecord(v) ? v : null;
  } catch {
    return null;
  }
}

/** Kill the whole process group of a detached child; ignore "already gone". */
function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* already exited */
    }
  }
}

export async function runTirion(opts: {
  bin: string;
  promptFile: string;
  cwd: string;
  timeoutS: number;
  env?: NodeJS.ProcessEnv;
  model?: string;
  graceMs?: number;
}): Promise<TirionRun> {
  const args = tirionArgs({ promptFile: opts.promptFile, timeoutS: opts.timeoutS, cwd: opts.cwd });
  const env = tirionEnv(opts.env ?? process.env, opts.model);
  const wallMs = opts.timeoutS * 1000 + (opts.graceMs ?? 30_000);
  const started = Date.now();

  const done = await new Promise<{
    exitCode: number | null;
    signal: string | null;
    stdout: string;
    spawnError: Error | null;
    timedOut: boolean;
  }>((resolve) => {
    let stdout = "";
    let stderrSize = 0;
    let timedOut = false;
    let settled = false;
    let escalate: NodeJS.Timeout | null = null;

    const child = spawn(opts.bin, args, { cwd: opts.cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"], shell: false });

    const finish = (r: { exitCode: number | null; signal: string | null; spawnError: Error | null }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(wall);
      if (escalate) clearTimeout(escalate);
      // A timed-out run may leave descendants behind; make sure none can keep editing the worktree.
      if (timedOut) killGroup(child.pid, "SIGKILL");
      resolve({ ...r, stdout, timedOut });
    };

    const wall = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid, "SIGTERM");
      escalate = setTimeout(() => killGroup(child.pid, "SIGKILL"), KILL_ESCALATION_MS);
    }, wallMs);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < MAX_CAPTURE) stdout += chunk.slice(0, MAX_CAPTURE - stdout.length);
    });
    // stderr is drained (so the child never blocks on a full pipe) but bounded and never persisted.
    child.stderr.on("data", (chunk: Buffer) => {
      stderrSize = Math.min(MAX_CAPTURE, stderrSize + chunk.length);
    });
    child.on("error", (e) => finish({ exitCode: null, signal: null, spawnError: e }));
    child.on("close", (code, signal) => finish({ exitCode: code, signal, spawnError: null }));
  });

  const durationMs = Date.now() - started;
  const base = { bin: opts.bin, args, exitCode: done.exitCode, signal: done.signal, durationMs };
  const empty = { outcome: null, exitClassification: null, sessionId: null, usage: null, summary: "", error: null, raw: null };

  if (done.spawnError) {
    return { ...base, ...empty, classification: "spawn-error", error: plainText(done.spawnError.message, 1000) };
  }

  const json = parseJsonObject(done.stdout);
  const outcomeRaw = json?.outcome;
  const outcome = typeof outcomeRaw === "string" ? outcomeRaw : isRecord(outcomeRaw) ? str(outcomeRaw.status) : null;
  const exitClassification = str(json?.exit_classification);
  const sessionId = str(json?.session_id);
  const usage = isRecord(json?.usage) ? sanitizeDetail(json.usage) : null;
  const rawError = errorText(json?.error);
  const finalText = str(json?.final_text);
  const summary = finalText ? plainText(finalText, 4000) : "";
  const error = rawError ? plainText(rawError, 1000) : null;
  const raw = json
    ? {
        final_text: summary || null,
        outcome: outcome === null ? null : { status: plainText(outcome, 200) },
        exit_classification: exitClassification === null ? null : plainText(exitClassification, 200),
        session_id: sessionId === null ? null : plainText(sessionId, 200),
        usage,
        error,
        exit_code: typeof json.exit_code === "number" ? json.exit_code : null,
      }
    : null;

  const lc = (s: string | null): string => (s ?? "").toLowerCase();
  const connectionLost = /connection[\s_-]*(lost|dropped)|lost[\s_-]*connection/.test(`${lc(exitClassification)} ${lc(rawError)}`);

  let classification: TirionClass;
  if (done.timedOut || done.exitCode === 143) classification = "timeout";
  else if (done.exitCode === 75 || connectionLost) classification = "connection-lost";
  else if (!json) classification = "malformed";
  else if (done.exitCode === 2) classification = "bad-command";
  else if (lc(outcome).includes("refus") || lc(exitClassification).includes("refus")) classification = "refusal";
  else if (done.exitCode === 0 && ((outcome !== null && SUCCESS_STATUSES.has(lc(outcome))) || lc(exitClassification) === "success"))
    classification = "success";
  else classification = "failed";

  return { ...base, classification, outcome, exitClassification, sessionId, usage, summary, error, raw };
}
