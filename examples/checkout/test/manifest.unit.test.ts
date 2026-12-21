import fs from "node:fs";
import path from "node:path";
import { parseManifest } from "@encore/contracts";
import { describe, expect, it } from "vitest";

describe("encore.manifest.json", () => {
  const raw: unknown = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../encore.manifest.json"), "utf8"));

  it("passes parseManifest", () => {
    const m = parseManifest(raw);
    expect(m.adapterId).toBe("bullmq-checkout@1");
    expect(m.hooks).toEqual(["H0", "H1", "H2", "H3", "H4"]);
  });

  it("keeps the hook client, provider and manifest protected", () => {
    const m = parseManifest(raw);
    expect(m.protectedPaths).toEqual(expect.arrayContaining(["src/lab-hooks.ts", "provider", "test/harness.ts", "encore.manifest.json"]));
    for (const p of m.editablePaths) expect(m.protectedPaths).not.toContain(p);
  });
});
