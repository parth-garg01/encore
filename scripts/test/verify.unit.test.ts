// Stub commands stand in for the suites: these tests start no lab, browser, Tirion or model.
import { describe, expect, it } from "vitest";
import { exitCode, formatTable, runSteps, summary, vitestOutcome } from "../release/steps.ts";
import type { Command } from "../release/steps.ts";
import { tirionMode, verifySteps } from "../release/verify-steps.ts";
import type { VerifyPrereqs } from "../release/verify-steps.ts";

const node = (code: string): Command => ({ bin: process.execPath, args: ["-e", code, "--"], cwd: import.meta.dirname });
/** Writes the JSON report that vitest would write, then exits. */
const vitestStub = (passed: number, failed: number, skipped: number, code = 0): Command =>
  node(`const f = process.argv.find((a) => a.startsWith("--outputFile.json=")).split("=")[1];
    require("fs").writeFileSync(f, JSON.stringify({ numPassedTests: ${passed}, numFailedTests: ${failed}, numPendingTests: ${skipped} }));
    process.exit(${code});`);

const all: VerifyPrereqs = {
  services: [
    { name: "postgres", ok: true, detail: "", fix: null },
    { name: "redis", ok: true, detail: "", fix: null },
  ],
  chromium: true,
  tirion: true,
  skipTirion: false,
};
const ok = (script: string): Command => (script.startsWith("test:") && script !== "test:e2e" ? vitestStub(3, 0, 1) : node(""));

async function verify(prereqs: VerifyPrereqs, command = ok) {
  const started: string[] = [];
  const rows = await runSteps(
    verifySteps(prereqs, (script) => {
      started.push(script);
      return command(script);
    }),
    () => {},
  );
  return { rows, started, status: Object.fromEntries(rows.map((r) => [r.name, r.status])) };
}

describe("npm run verify", () => {
  it("runs every suite in order and exits 0 when all pass", async () => {
    const { rows, started } = await verify(all);
    expect(started).toEqual(["check", "build", "test:unit", "test:smoke", "test:integration", "test:recovery", "test:e2e"]);
    expect(rows.every((r) => r.status === "passed")).toBe(true);
    expect(exitCode(rows)).toBe(0);
    expect(formatTable(rows)).toMatch(/smoke +PASSED .*3 passed, 0 failed, 1 skipped/);
    expect(summary("verify", rows)).toBe("verify: PASSED (7 passed, 0 failed, 0 blocked)");
  });

  it("goes on after a failure and exits 1", async () => {
    const { rows, started, status } = await verify(all, (s) => (s === "build" ? node("process.exit(3)") : ok(s)));
    expect(started).toHaveLength(7);
    expect(status).toMatchObject({ build: "failed", unit: "passed", e2e: "passed" });
    expect(rows[1]?.detail).toBe("exit code 3");
    expect(exitCode(rows)).toBe(1);
  });

  it("blocks only the suites whose prerequisite is missing, does not start them, and exits 2", async () => {
    const services = [all.services[0]!, { name: "redis", ok: false, detail: "no Redis 8.12.2 binary found", fix: "build it" }];
    const { rows, started, status } = await verify({ ...all, services, chromium: false });
    expect(status).toEqual({
      check: "passed",
      build: "passed",
      unit: "passed",
      smoke: "blocked",
      integration: "blocked",
      recovery: "passed",
      e2e: "blocked",
    });
    expect(started).toEqual(["check", "build", "test:unit", "test:recovery"]);
    expect(exitCode(rows)).toBe(2);
    expect(formatTable(rows)).toMatch(/BLOCKED .*redis: no Redis 8\.12\.2 binary found\n +Fix: build it/);
    expect(formatTable(rows)).toContain("npx playwright install chromium");
  });

  it("prints the Tirion mode, and blocks the smoke suite when real Tirion is expected but missing", async () => {
    expect(tirionMode(all)).toContain("REAL");
    expect(tirionMode({ tirion: true, skipTirion: true })).toContain("SKIPPED");
    expect((await verify({ ...all, tirion: false })).status.smoke).toBe("blocked");
    expect((await verify({ ...all, tirion: false, skipTirion: true })).status.smoke).toBe("passed");
  });
});

describe("vitestOutcome", () => {
  const status = async (c: Command, allowSkips = true) => (await vitestOutcome(c, { allowSkips })).status;
  it("does not trust exit code 0 alone", async () => {
    expect(await status(vitestStub(0, 0, 4))).toBe("blocked");
    expect(await status(vitestStub(2, 0, 1), false)).toBe("blocked");
    expect(await status(vitestStub(2, 1, 0))).toBe("failed");
    expect(await status(node(""))).toBe("failed");
  });
  it("fails on a non-zero exit code and on a command that does not start", async () => {
    expect(await status(vitestStub(2, 0, 0, 1))).toBe("failed");
    expect(await status({ bin: "/does/not/exist", args: [], cwd: import.meta.dirname })).toBe("failed");
  });
  it("never reports an empty list of steps as a pass", () => {
    expect(exitCode([])).toBe(2);
  });
});
