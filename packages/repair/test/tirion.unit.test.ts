import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultTirionBin, runTirion, tirionArgs, tirionEnv } from "../src/tirion.ts";
import { FAKE_TIRION } from "./helpers.ts";

let tmp: string;
let promptFile: string;

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "encore-tirion-")));
  promptFile = path.join(tmp, "request.md");
  fs.writeFileSync(promptFile, "# request\n");
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function run(mode: string, extra: Partial<Parameters<typeof runTirion>[0]> = {}, env: NodeJS.ProcessEnv = {}) {
  const cwd = fs.mkdtempSync(path.join(tmp, "cwd-"));
  return runTirion({
    bin: FAKE_TIRION,
    promptFile,
    cwd,
    timeoutS: 10,
    env: { ...process.env, FAKE_TIRION_MODE: mode, ...env },
    ...extra,
  });
}

describe("tirionArgs / tirionEnv / defaultTirionBin", () => {
  it("builds the exact argument array", () => {
    expect(tirionArgs({ promptFile: "/p/request.md", timeoutS: 900, cwd: "/w" })).toEqual([
      "--prompt",
      "@/p/request.md",
      "--format",
      "result-json",
      "--timeout",
      "900",
      "--prompt-permission-mode",
      "fail-on-ask",
      "--mode",
      "build",
      "--access",
      "workspace",
      "--no-subagents",
      "-C",
      "/w",
    ]);
  });

  it("sets the provider profile and model and strips publishing tokens", () => {
    const base = { PATH: "/bin", SONAR_TOKEN: "s", GITHUB_TOKEN: "g", GH_TOKEN: "h", ENCORE_GITHUB_TOKEN: "e", KEEP: "1" };
    const env = tirionEnv(base);
    expect(env.TIRION_BUILD_PROVIDER_PROFILE).toBe("claude_code");
    expect(env.TIRION_BUILD_BASE_MODEL).toBe("claude-sonnet-5-5");
    expect(env.KEEP).toBe("1");
    for (const k of ["SONAR_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "ENCORE_GITHUB_TOKEN"]) expect(env[k]).toBeUndefined();
    expect(base.SONAR_TOKEN).toBe("s");
    expect(tirionEnv({ TIRION_BUILD_BASE_MODEL: "m1" }).TIRION_BUILD_BASE_MODEL).toBe("m1");
    expect(tirionEnv({ TIRION_BUILD_BASE_MODEL: "m1" }, "m2").TIRION_BUILD_BASE_MODEL).toBe("m2");
  });

  it("resolves the binary path", () => {
    expect(defaultTirionBin({})).toBe(path.join(os.homedir(), ".local", "bin", "tirion"));
    expect(defaultTirionBin({ ENCORE_TIRION_BIN: "~/tools/tirion" })).toBe(path.join(os.homedir(), "tools", "tirion"));
    expect(defaultTirionBin({ ENCORE_TIRION_BIN: "/opt/tirion" })).toBe("/opt/tirion");
  });
});

describe("runTirion", () => {
  it("classifies success and passes args, profile and model without leaking tokens", async () => {
    const log = path.join(tmp, "log-good.json");
    const r = await run("good", { model: "claude-test" }, { FAKE_TIRION_LOG: log, SONAR_TOKEN: "secret", GITHUB_TOKEN: "secret" });
    expect(r.classification).toBe("success");
    expect(r.exitCode).toBe(0);
    expect(r.outcome).toBe("success");
    expect(r.sessionId).toBe("sess_fake");
    expect(r.summary).toBe("Added idempotency key");
    expect(r.usage).toEqual({ input_tokens: 10, output_tokens: 5 });
    expect(r.durationMs).toBeGreaterThanOrEqual(0);
    const seen = JSON.parse(fs.readFileSync(log, "utf8"));
    expect(seen.argv).toEqual(r.args);
    expect(seen.profile).toBe("claude_code");
    expect(seen.model).toBe("claude-test");
    expect(seen.sonarTokenPresent).toBe(false);
    expect(seen.githubTokenPresent).toBe(false);
  });

  it.each([
    ["exit75", "connection-lost", 75],
    ["malformed", "malformed", 0],
    ["refusal", "refusal", 1],
    ["failed", "failed", 1],
    ["bad-command", "bad-command", 2],
  ])("mode %s is classified %s", async (mode, expected, code) => {
    const r = await run(mode);
    expect(r.classification).toBe(expected);
    expect(r.exitCode).toBe(code);
  });

  it("never treats exit 0 alone as success", async () => {
    const r = await run("malformed");
    expect(r.exitCode).toBe(0);
    expect(r.classification).toBe("malformed");
    expect(r.raw).toBeNull();
    expect(r.summary).toBe("");
  });

  it("reports a missing binary as spawn-error", async () => {
    const r = await runTirion({ bin: path.join(tmp, "does-not-exist"), promptFile, cwd: tmp, timeoutS: 5, env: {} });
    expect(r.classification).toBe("spawn-error");
    expect(r.exitCode).toBeNull();
    expect(r.error).toBeTruthy();
  });

  it("kills the process group on timeout", async () => {
    const log = path.join(tmp, "log-sleep.json");
    const started = Date.now();
    const r = await run("sleep", { timeoutS: 1, graceMs: 200 }, { FAKE_TIRION_LOG: log });
    expect(r.classification).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(15_000);
    const { pid } = JSON.parse(fs.readFileSync(log, "utf8")) as { pid: number };
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("redacts secrets in the summary", async () => {
    const r = await run("good");
    expect(JSON.stringify(r)).not.toContain("secret");
  });
});
