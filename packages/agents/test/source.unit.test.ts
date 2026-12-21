import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SourceAccessError, readApprovedSource } from "../src/index.ts";

describe("readApprovedSource", () => {
  let base: string;
  let sourceDir: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "encore-source-"));
    sourceDir = join(base, "src");
    mkdirSync(join(sourceDir, "lib"), { recursive: true });
    writeFileSync(join(sourceDir, "worker.ts"), "export const worker = 1;\n");
    writeFileSync(join(sourceDir, "secret.ts"), "secret");
    writeFileSync(join(sourceDir, "lib", "util.ts"), "export const util = 2;\n");
    writeFileSync(join(sourceDir, "big.ts"), "x".repeat(100));
    writeFileSync(join(base, "outside.txt"), "outside");
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it("reads an allowed file and a file under an allowed directory", () => {
    expect(readApprovedSource({ sourceDir, relPath: "worker.ts", allow: ["worker.ts"] })).toEqual({
      path: "worker.ts",
      content: "export const worker = 1;\n",
      truncated: false,
    });
    expect(readApprovedSource({ sourceDir, relPath: "./lib/util.ts", allow: ["lib"] }).content).toContain("util");
  });

  it("refuses a path that is not on the allow list", () => {
    expect(() => readApprovedSource({ sourceDir, relPath: "secret.ts", allow: ["worker.ts"] })).toThrow(SourceAccessError);
    expect(() => readApprovedSource({ sourceDir, relPath: "lib/util.ts", allow: ["li"] })).toThrow(/not approved/);
  });

  it("refuses .. and absolute paths", () => {
    for (const relPath of ["../outside.txt", "lib/../../outside.txt", "..", "/etc/passwd", "lib/..\\x"]) {
      expect(() => readApprovedSource({ sourceDir, relPath, allow: ["", "lib", "../outside.txt", "/etc/passwd"] })).toThrow(
        SourceAccessError,
      );
    }
  });

  it("refuses a symlink that escapes sourceDir", () => {
    symlinkSync(join(base, "outside.txt"), join(sourceDir, "link.txt"));
    expect(() => readApprovedSource({ sourceDir, relPath: "link.txt", allow: ["link.txt"] })).toThrow(/outside the source directory/);
    symlinkSync(base, join(sourceDir, "linkdir"));
    expect(() => readApprovedSource({ sourceDir, relPath: "linkdir/outside.txt", allow: ["linkdir"] })).toThrow(/outside/);
  });

  it("allows a symlink that stays inside sourceDir", () => {
    symlinkSync(join(sourceDir, "worker.ts"), join(sourceDir, "alias.ts"));
    expect(readApprovedSource({ sourceDir, relPath: "alias.ts", allow: ["alias.ts"] }).content).toContain("worker");
  });

  it("truncates at the size cap", () => {
    const small = readApprovedSource({ sourceDir, relPath: "big.ts", allow: ["big.ts"], maxBytes: 10 });
    expect(small.content).toBe("x".repeat(10));
    expect(small.truncated).toBe(true);
    expect(readApprovedSource({ sourceDir, relPath: "big.ts", allow: ["big.ts"] }).truncated).toBe(false);
  });

  it("refuses missing files and directories", () => {
    expect(() => readApprovedSource({ sourceDir, relPath: "missing.ts", allow: ["missing.ts"] })).toThrow(/not found/);
    expect(() => readApprovedSource({ sourceDir, relPath: "lib", allow: ["lib"] })).toThrow(/not a regular file/);
  });
});
