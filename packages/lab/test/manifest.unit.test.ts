import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ManifestError } from "@encore/contracts";
import { isInside, resolveManifest } from "../src/manifest.ts";

const FIXTURE = JSON.parse(readFileSync(new URL("../../contracts/fixtures/manifest.checkout.json", import.meta.url), "utf8")) as Record<
  string,
  unknown
>;

const tmpDirs: string[] = [];
function tmp(prefix: string): string {
  const d = mkdtempSync(path.join(os.tmpdir(), `encore-lab-${prefix}-`));
  tmpDirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

const GIT = ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false"];
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", [...GIT, ...args], { cwd, encoding: "utf8" }).trim();
}

interface RepoOpts {
  manifest?: Record<string, unknown>;
  /** Called after files are written, before the commit. */
  prepare?: (dir: string) => void;
  skipWorker?: boolean;
  init?: boolean;
}

function makeRepo(opts: RepoOpts = {}): { dir: string; manifestPath: string } {
  const dir = tmp("repo");
  mkdirSync(path.join(dir, "src"), { recursive: true });
  mkdirSync(path.join(dir, "migrations"), { recursive: true });
  if (!opts.skipWorker) writeFileSync(path.join(dir, "src/worker.ts"), "export {};\n");
  writeFileSync(path.join(dir, "src/api.ts"), "export {};\n");
  writeFileSync(path.join(dir, "migrations/001.sql"), "select 1;\n");
  const manifestPath = path.join(dir, "encore.manifest.json");
  writeFileSync(manifestPath, JSON.stringify({ ...FIXTURE, ...opts.manifest }, null, 2));
  opts.prepare?.(dir);
  if (opts.init !== false) {
    git(dir, "init", "-q");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "init");
  }
  return { dir, manifestPath };
}

async function rejection(p: Promise<unknown>): Promise<ManifestError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ManifestError);
    return err as ManifestError;
  }
  throw new Error("expected resolveManifest to reject");
}

describe("isInside", () => {
  it("uses path semantics, not string prefixes", () => {
    expect(isInside("/a/b", "/a")).toBe(true);
    expect(isInside("/a", "/a")).toBe(true);
    expect(isInside("/a/b/c", "/a/b")).toBe(true);
    expect(isInside("/ab", "/a")).toBe(false);
    expect(isInside("/a/../b", "/a")).toBe(false);
    expect(isInside("/", "/a")).toBe(false);
  });
});

describe("resolveManifest", () => {
  it("resolves a valid manifest and pins HEAD", async () => {
    const { dir, manifestPath } = makeRepo();
    const a = await resolveManifest(manifestPath);
    expect(a.sourceSha).toMatch(/^[0-9a-f]{40}$/);
    expect(a.sourceSha).toBe(git(dir, "rev-parse", "HEAD"));
    expect(a.sourceDir).toBe(realpathSync(dir));
    expect(a.manifestPath).toBe(realpathSync(manifestPath));
    expect(a.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    const b = await resolveManifest(manifestPath);
    expect(b.digest).toBe(a.digest);
    expect(a.manifest.name).toBe("checkout");
  });

  it("accepts a pinned existing SHA", async () => {
    const { dir, manifestPath } = makeRepo();
    const sha = git(dir, "rev-parse", "HEAD");
    writeFileSync(manifestPath, JSON.stringify({ ...FIXTURE, sourceRevision: sha }));
    expect((await resolveManifest(manifestPath)).sourceSha).toBe(sha);
  });

  it("rejects a pinned unknown SHA", async () => {
    const { manifestPath } = makeRepo({ manifest: { sourceRevision: "a".repeat(40) } });
    const err = await rejection(resolveManifest(manifestPath));
    expect(err.message).toContain("is not a commit");
  });

  it("rejects a missing manifest with a hint", async () => {
    const err = await rejection(resolveManifest(path.join(tmp("none"), "nope.json")));
    expect(err.message).toContain("manifest not found at");
    expect(err.message).toContain("--manifest");
  });

  it("rejects invalid JSON and oversized manifests", async () => {
    const dir = tmp("badjson");
    const p = path.join(dir, "m.json");
    writeFileSync(p, "{not json");
    expect((await rejection(resolveManifest(p))).message).toContain("not valid JSON");
    writeFileSync(p, JSON.stringify({ pad: "x".repeat(70 * 1024) }));
    expect((await rejection(resolveManifest(p))).message).toContain("limit");
  });

  it("rejects a directory given as the manifest path", async () => {
    const dir = tmp("dirmanifest");
    expect((await rejection(resolveManifest(dir))).message).toContain("not a regular file");
  });

  it("T20: rejects a src symlink that points outside the repo", async () => {
    const outside = tmp("outside");
    mkdirSync(path.join(outside, "lib"));
    writeFileSync(path.join(outside, "lib/worker.ts"), "export {};\n");
    writeFileSync(path.join(outside, "lib/api.ts"), "export {};\n");
    const { manifestPath } = makeRepo({
      manifest: { entry: { worker: "linked/lib/worker.ts", api: "linked/lib/api.ts", migrations: "migrations" } },
      prepare: (dir) => symlinkSync(outside, path.join(dir, "linked")),
    });
    const err = await rejection(resolveManifest(manifestPath));
    expect(err.message).toContain("symlink escape");
    expect(err.message).toContain("entry.worker");
  });

  it("rejects an editable path that is a symlink to /tmp", async () => {
    const { manifestPath } = makeRepo({
      manifest: { editablePaths: ["src/worker.ts", "scratch"] },
      prepare: (dir) => symlinkSync(realpathSync(os.tmpdir()), path.join(dir, "scratch")),
    });
    const err = await rejection(resolveManifest(manifestPath));
    expect(err.message).toContain("editablePaths.1");
    expect(err.message).toContain("scratch");
  });

  it("rejects a protected path under a symlinked directory even if the leaf does not exist", async () => {
    const outside = tmp("outside2");
    const { manifestPath } = makeRepo({
      manifest: { protectedPaths: ["escape/new-file.ts"] },
      prepare: (dir) => symlinkSync(outside, path.join(dir, "escape")),
    });
    expect((await rejection(resolveManifest(manifestPath))).message).toContain("protectedPaths.0");
  });

  it("rejects an unknown hook and names it", async () => {
    const { manifestPath } = makeRepo({ manifest: { hooks: ["H0", "H9"] } });
    const err = await rejection(resolveManifest(manifestPath));
    expect(err.message).toContain("H9");
    for (const h of ["H0", "H1", "H2", "H3", "H4"]) expect(err.message).toContain(h);
  });

  it("rejects URLs in sourceRoot and entry", async () => {
    const a = makeRepo({ manifest: { sourceRoot: "https://evil.example/x" } });
    await rejection(resolveManifest(a.manifestPath));
    const b = makeRepo({ manifest: { entry: { worker: "https://evil.example/x", api: "src/api.ts", migrations: "migrations" } } });
    await rejection(resolveManifest(b.manifestPath));
  });

  it("rejects a command key as an unknown key", async () => {
    const { manifestPath } = makeRepo({ manifest: { command: "rm -rf /" } });
    const err = await rejection(resolveManifest(manifestPath));
    expect(err.message).toContain("command");
  });

  it("rejects an unsupported adapter and lists the supported one", async () => {
    const { manifestPath } = makeRepo({ manifest: { adapterId: "sidekiq@1" } });
    const err = await rejection(resolveManifest(manifestPath));
    expect(err.message).toContain("bullmq-checkout@1");
  });

  it("rejects a missing entry.worker", async () => {
    const { manifestPath, dir } = makeRepo({ skipWorker: true });
    const err = await rejection(resolveManifest(manifestPath));
    expect(err.message).toContain("entry.worker src/worker.ts does not exist under");
    expect(err.message).toContain(realpathSync(dir));
  });

  it("rejects a manifest outside any git repository", async () => {
    const { manifestPath } = makeRepo({ init: false });
    const err = await rejection(resolveManifest(manifestPath));
    expect(err.message).toContain("not inside a git repository");
  });

  it("rejects when allowedRoots excludes the repo, accepts when it includes it", async () => {
    const { manifestPath, dir } = makeRepo();
    const err = await rejection(resolveManifest(manifestPath, { allowedRoots: [tmp("other")] }));
    expect(err.message).toContain("not an approved local repository");
    const ok = await resolveManifest(manifestPath, { allowedRoots: [path.dirname(dir)] });
    expect(ok.sourceDir).toBe(realpathSync(dir));
  });

  it("rejects a sourceRoot that resolves outside the repository", async () => {
    const outside = tmp("outside3");
    mkdirSync(path.join(outside, "src"));
    writeFileSync(path.join(outside, "src/worker.ts"), "");
    writeFileSync(path.join(outside, "src/api.ts"), "");
    mkdirSync(path.join(outside, "migrations"));
    const { manifestPath } = makeRepo({
      manifest: { sourceRoot: "sub" },
      prepare: (dir) => symlinkSync(outside, path.join(dir, "sub")),
    });
    const err = await rejection(resolveManifest(manifestPath));
    expect(err.message).toContain("outside the repository");
  });

  it("uses an argument array for git (a hostile gitBin path is not run through a shell)", async () => {
    const { manifestPath } = makeRepo();
    const err = await rejection(resolveManifest(manifestPath, { gitBin: "git; echo pwned" }));
    expect(err.message).toContain("not inside a git repository");
  });
});
