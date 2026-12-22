import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { classifyFailure, runRegressionTest } from "../src/regression.ts";

describe("classifyFailure", () => {
  it.each([
    ["AssertionError [ERR_ASSERTION]: Expected values to be strictly equal", "assertion"],
    ["code: 'ERR_ASSERTION'", "assertion"],
    ["SyntaxError: Unexpected token", "compile"],
    ["Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/x/y.ts'", "compile"],
    ["Error [ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX]: TypeScript enum is not supported", "compile"],
    ["Error [ERR_INVALID_TYPESCRIPT_SYNTAX]: bad", "compile"],
    ["Error: Cannot find module 'left-pad'", "compile"],
    ["SyntaxError: The requested module './a.ts' does not provide an export named 'foo'", "compile"],
    // compile patterns are checked first
    ["AssertionError: x\nSyntaxError: y", "compile"],
    ["Error: boom", "other"],
    ["", "other"],
    ["Error: scenario blocked: infrastructure error: postgres unreachable", "other"],
    ["Error: scenario inconclusive: hook H3 was never reached", "other"],
  ])("%j -> %s", (output, kind) => {
    expect(classifyFailure(output)).toBe(kind);
  });
});

describe("runRegressionTest", () => {
  let dir: string;
  let outside: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "encore-regression-"));
    outside = await mkdtemp(join(tmpdir(), "encore-regression-out-"));
    await mkdir(join(dir, "test"), { recursive: true });
    const head = 'import assert from "node:assert/strict";\nimport { test } from "node:test";\n';
    await writeFile(join(dir, "test", "pass.test.ts"), `${head}test("ok", () => { assert.equal(1, 1); });\n`);
    await writeFile(join(dir, "test", "fail.test.ts"), `${head}test("bad", () => { assert.equal(1, 2, "order A charged twice"); });\n`);
    await writeFile(join(dir, "test", "syntax.test.ts"), "const = ;\n");
    await writeFile(
      join(dir, "test", "hang.test.ts"),
      `${head}test("hang", async () => { await new Promise(() => setInterval(() => undefined, 1000)); });\n`,
    );
    await writeFile(join(outside, "evil.test.ts"), "export {};\n");
    await symlink(join(outside, "evil.test.ts"), join(dir, "test", "link.test.ts"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  it("rejects paths that are a caller bug", async () => {
    await expect(runRegressionTest(dir, "../x.test.ts")).rejects.toThrow(/\.\./);
    await expect(runRegressionTest(dir, "test/../../x.test.ts")).rejects.toThrow(/\.\./);
    await expect(runRegressionTest(dir, "/abs.test.ts")).rejects.toThrow(/relative/);
    await expect(runRegressionTest(dir, "x.ts")).rejects.toThrow(/\.test\.ts/);
    await expect(runRegressionTest(dir, "test/missing.test.ts")).rejects.toThrow(/does not exist/);
    await expect(runRegressionTest(dir, "test/link.test.ts")).rejects.toThrow(/escapes/);
  });

  it("passes a passing test", async () => {
    const r = await runRegressionTest(dir, "test/pass.test.ts");
    expect(r.passed).toBe(true);
    expect(r.failureKind).toBeNull();
    expect(r.exitCode).toBe(0);
  });

  it("classifies a failing assertion", async () => {
    const r = await runRegressionTest(dir, "test/fail.test.ts");
    expect(r.passed).toBe(false);
    expect(r.failureKind).toBe("assertion");
    expect(r.exitCode).not.toBe(0);
    expect(r.output).toContain("order A charged twice");
  });

  it("classifies a syntax error as compile", async () => {
    const r = await runRegressionTest(dir, "test/syntax.test.ts");
    expect(r.passed).toBe(false);
    expect(r.failureKind).toBe("compile");
  });

  it("kills a hung test and reports a timeout", async () => {
    const r = await runRegressionTest(dir, "test/hang.test.ts", { timeoutMs: 1500 });
    expect(r.passed).toBe(false);
    expect(r.failureKind).toBe("timeout");
  });
});
