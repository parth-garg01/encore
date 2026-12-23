import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { speak } from "../src/cli-inspect.ts";

const dir = mkdtempSync(join(tmpdir(), "encore-speak-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("passes the note on stdin and returns the audio file", () => {
  const program = join(dir, "say");
  writeFileSync(program, '#!/bin/sh\nfor a in "$@"; do case "$a" in *.m4a) cat > "$a";; esac; done\n');
  chmodSync(program, 0o755);
  const file = join(dir, "morning.m4a");
  expect(speak("Good morning.", file, program)).toBe(file);
  expect(readFileSync(file, "utf8")).toBe("Good morning.");
});

it("reports a missing speech program as an unavailable capability", () => {
  expect(() => speak("Good morning.", join(dir, "x.m4a"), join(dir, "missing"))).toThrow("the `say` program of macOS");
});
