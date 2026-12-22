import { spawn as nodeSpawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import type { Readable, Writable } from "node:stream";
import type { Message, ModelProvider, ModelRequest } from "@future-agi/omega-core";
import { ModelCallError } from "../types.ts";
import { messageText } from "./messages.ts";

/** The slice of a child process this provider uses; the real `spawn` result and test fakes both satisfy it. */
export interface ChildLike extends EventEmitter {
  stdin: Writable | null;
  stdout: Readable | null;
  stderr: Readable | null;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export interface SpawnOptionsLike {
  shell: false;
  stdio: ["pipe", "pipe", "pipe"];
  env: NodeJS.ProcessEnv;
  cwd?: string;
}
export type SpawnLike = (command: string, args: string[], options: SpawnOptionsLike) => ChildLike;

export interface ClaudeCodeProviderConfig {
  id: string;
  model: string;
  timeoutMs: number;
  bin?: string;
  spawn?: SpawnLike;
  env?: NodeJS.ProcessEnv;
  /** Working directory of the child. Defaults to the OS temp dir so no project instructions are picked up. */
  cwd?: string;
}

/** Environment variables that would make `claude` bill an API key or detect a nested session instead of using the user's login. */
export const STRIPPED_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDECODE"] as const;

export function claudeArgs(model: string): string[] {
  return [
    "-p",
    "--output-format",
    "json",
    "--permission-mode",
    "default",
    "--tools",
    "",
    "--strict-mcp-config",
    "--mcp-config",
    '{"mcpServers":{}}',
    "--setting-sources",
    "",
    "--model",
    model,
  ];
}

export function claudeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...env };
  for (const key of STRIPPED_ENV) delete copy[key];
  return copy;
}

/** System content + blank line + user content, as one stdin prompt. */
export function buildStdinPrompt(messages: readonly Message[]): string {
  const system = messages
    .filter((m) => m.role === "system")
    .map(messageText)
    .join("\n\n");
  const rest = messages
    .filter((m) => m.role !== "system")
    .map(messageText)
    .join("\n\n");
  return `${system}\n\n${rest}`;
}

/**
 * Model provider that shells out to the user's own `claude` CLI in print mode.
 *
 * This mirrors Omega's official `claude-code` backend (`omega code-worker --provider claude-code`), the only route
 * Omega documents for a Claude subscription. Encore never reads, stores or forwards credentials: the CLI uses its own
 * login, and API-key variables are removed from the child environment so a key can never silently take over.
 */
export function createClaudeCodeProvider(config: ClaudeCodeProviderConfig): ModelProvider {
  const bin = config.bin ?? "claude";
  const spawn: SpawnLike = config.spawn ?? (nodeSpawn as unknown as SpawnLike);
  const baseEnv = config.env ?? process.env;
  return {
    id: config.id,
    supports: ["text"],
    async generate(request: ModelRequest) {
      const content = await runClaude({
        bin,
        spawn,
        args: claudeArgs(config.model),
        env: claudeEnv(baseEnv),
        cwd: config.cwd ?? tmpdir(),
        prompt: buildStdinPrompt(request.messages),
        timeoutMs: config.timeoutMs,
        signal: request.signal,
      });
      return { content };
    },
  };
}

interface RunArgs {
  bin: string;
  spawn: SpawnLike;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  prompt: string;
  timeoutMs: number;
  signal: AbortSignal | undefined;
}

const MAX_STDOUT = 8 * 1024 * 1024;

function runClaude(run: RunArgs): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (run.signal?.aborted) {
      reject(new ModelCallError("aborted"));
      return;
    }
    let child: ChildLike;
    try {
      child = run.spawn(run.bin, run.args, { shell: false, stdio: ["pipe", "pipe", "pipe"], env: run.env, cwd: run.cwd });
    } catch (err) {
      reject(new ModelCallError(`spawn failed: ${describe(err)}`, { cause: err }));
      return;
    }

    let settled = false;
    let stdout = "";
    let stderr = "";
    const onAbort = (): void => finish(new ModelCallError("aborted"), true);

    function finish(err: ModelCallError | null, kill: boolean, value?: string): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      run.signal?.removeEventListener("abort", onAbort);
      if (kill) {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
      }
      if (err) reject(err);
      else resolve(value ?? "");
    }

    const timer = setTimeout(() => finish(new ModelCallError("timeout"), true), run.timeoutMs);
    run.signal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", (err: Error) => finish(new ModelCallError(`spawn failed: ${describe(err)}`, { cause: err }), false));
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string | Buffer) => {
      stdout += chunk.toString();
      if (stdout.length > MAX_STDOUT) finish(new ModelCallError("claude output too large"), true);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string | Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString();
    });
    child.stdin?.on("error", () => {
      // the child may exit before reading its prompt; the close handler reports the failure
    });
    child.stdin?.end(run.prompt);

    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      if (code !== 0) {
        const why = code === null ? `signal ${signal ?? "unknown"}` : `code ${code}`;
        finish(new ModelCallError(`claude exited with ${why}: ${snippet(stderr || stdout)}`), false);
        return;
      }
      try {
        finish(null, false, parseResult(stdout));
      } catch (err) {
        finish(err instanceof ModelCallError ? err : new ModelCallError(describe(err), { cause: err }), false);
      }
    });
  });
}

function parseResult(stdout: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new ModelCallError(`claude printed unparseable output: ${snippet(stdout)}`);
  }
  const body = Array.isArray(parsed) ? [...parsed].reverse().find((p) => isRecord(p) && p.type === "result") : parsed;
  if (!isRecord(body)) throw new ModelCallError("claude output has no result object");
  if (body.is_error === true)
    throw new ModelCallError(`claude reported an error: ${snippet(typeof body.result === "string" ? body.result : JSON.stringify(body))}`);
  if (typeof body.result !== "string") throw new ModelCallError("claude output has no string result");
  return body.result;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function snippet(text: string): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > 300 ? `${one.slice(0, 300)}…` : one;
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
