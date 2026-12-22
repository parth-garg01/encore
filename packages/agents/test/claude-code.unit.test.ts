import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelRequest } from "@future-agi/omega-core";
import { afterEach, describe, expect, it } from "vitest";
import { ModelCallError, claudeArgs, createClaudeCodeProvider } from "../src/index.ts";
import { fakeSpawn, finishWith } from "./helpers.ts";

function request(system: string, user: string, signal?: AbortSignal): ModelRequest {
  return {
    agent: { id: "scout" },
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    tools: [],
    modalities: ["text"],
    ...(signal ? { signal } : {}),
  } as unknown as ModelRequest;
}

const EXPECTED_ARGS = [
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
  "claude-haiku-4-5",
];

describe("claude-code provider (fake spawn)", () => {
  it("spawns claude with the exact argv, no shell, a scrubbed env and the prompt on stdin", async () => {
    const { spawn, calls } = fakeSpawn((child) =>
      finishWith(child, JSON.stringify({ type: "result", result: '{"ok":1}', is_error: false })),
    );
    const provider = createClaudeCodeProvider({
      id: "cc",
      model: "claude-haiku-4-5",
      timeoutMs: 5000,
      bin: "/opt/claude",
      spawn,
      env: { PATH: "/usr/bin:/bin", HOME: "/home/x", ANTHROPIC_API_KEY: "k", ANTHROPIC_AUTH_TOKEN: "t", CLAUDECODE: "1" },
    });
    const res = await provider.generate(request("SYSTEM", "USER"));
    expect(res.content).toBe('{"ok":1}');

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.command).toBe("/opt/claude");
    expect(call.args).toEqual(EXPECTED_ARGS);
    expect(call.args).toEqual(claudeArgs("claude-haiku-4-5"));
    expect(call.options.shell).toBe(false);
    expect(call.options.stdio).toEqual(["pipe", "pipe", "pipe"]);
    expect(call.options.env.PATH).toBe("/usr/bin:/bin");
    expect(call.options.env.HOME).toBe("/home/x");
    for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDECODE"]) expect(key in call.options.env).toBe(false);
    expect(call.child.prompt).toBe("SYSTEM\n\nUSER");
  });

  it("rejects with ModelCallError when the result is an error", async () => {
    const { spawn } = fakeSpawn((child) =>
      finishWith(child, JSON.stringify({ type: "result", result: "Credit balance too low", is_error: true })),
    );
    const provider = createClaudeCodeProvider({ id: "cc", model: "m", timeoutMs: 5000, spawn, env: {} });
    const err = await provider.generate(request("s", "u")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelCallError);
    expect((err as Error).message).toMatch(/Credit balance/);
  });

  it("rejects on a non-zero exit, unparseable output and a missing result", async () => {
    const cases: [string, number, string, RegExp][] = [
      ["", 2, "boom", /exited with code 2: boom/],
      ["not json", 0, "", /unparseable/],
      [JSON.stringify({ type: "result" }), 0, "", /no string result/],
    ];
    for (const [stdout, code, stderr, pattern] of cases) {
      const { spawn } = fakeSpawn((child) => finishWith(child, stdout, code, stderr));
      const provider = createClaudeCodeProvider({ id: "cc", model: "m", timeoutMs: 5000, spawn, env: {} });
      const err = await provider.generate(request("s", "u")).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ModelCallError);
      expect((err as Error).message).toMatch(pattern);
    }
  });

  it("kills the child and rejects with timeout", async () => {
    const { spawn, calls } = fakeSpawn(() => {
      // never answers
    });
    const provider = createClaudeCodeProvider({ id: "cc", model: "m", timeoutMs: 40, spawn, env: {} });
    const err = await provider.generate(request("s", "u")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelCallError);
    expect((err as Error).message).toBe("timeout");
    expect(calls[0]!.child.killed).toBe("SIGKILL");
  });

  it("kills the child when the request is aborted", async () => {
    const { spawn, calls } = fakeSpawn(() => {});
    const provider = createClaudeCodeProvider({ id: "cc", model: "m", timeoutMs: 5000, spawn, env: {} });
    const controller = new AbortController();
    const pending = provider.generate(request("s", "u", controller.signal)).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 20));
    controller.abort();
    const err = await pending;
    expect((err as Error).message).toBe("aborted");
    expect(calls[0]!.child.killed).toBe("SIGKILL");
  });

  it("reports a spawn error event", async () => {
    const { spawn, calls } = fakeSpawn(() => {});
    const provider = createClaudeCodeProvider({ id: "cc", model: "m", timeoutMs: 5000, spawn, env: {} });
    const pending = provider.generate(request("s", "u")).catch((e: unknown) => e);
    calls[0]!.child.emit("error", Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT" }));
    const err = await pending;
    expect(err).toBeInstanceOf(ModelCallError);
    expect((err as Error).message).toMatch(/ENOENT/);
  });
});

describe("claude-code provider (real child process)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("runs a real executable end to end", async () => {
    const dir = mkdtempSync(join(tmpdir(), "encore-claude-bin-"));
    dirs.push(dir);
    const bin = join(dir, "fake-claude");
    // The script drains stdin (the prompt), then prints a claude-style result; it records its argv for the assertion.
    writeFileSync(
      bin,
      `#!${process.execPath}\n` +
        `let input = "";\nprocess.stdin.on("data", (c) => (input += c));\n` +
        `process.stdin.on("end", () => {\n` +
        `  const ok = process.argv.slice(2).join("|") === ${JSON.stringify(EXPECTED_ARGS.join("|"))} && input === "SYS\\n\\nUSR" && !process.env.ANTHROPIC_API_KEY;\n` +
        `  process.stdout.write(JSON.stringify({ type: "result", result: JSON.stringify({ ok: ok ? 1 : 0 }), is_error: false }));\n` +
        `});\n`,
    );
    chmodSync(bin, 0o755);
    const provider = createClaudeCodeProvider({
      id: "cc",
      model: "claude-haiku-4-5",
      timeoutMs: 20_000,
      bin,
      env: { ...process.env, ANTHROPIC_API_KEY: "should-be-removed" },
    });
    const res = await provider.generate(request("SYS", "USR"));
    expect(res.content).toBe('{"ok":1}');
  });
});
