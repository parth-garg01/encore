import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import type { Stats } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { HOOKS, ManifestError, canonicalJson, parseManifest, sha256 } from "@encore/contracts";
import type { TargetManifest, TargetManifestResolved } from "@encore/contracts";

const execFileAsync = promisify(execFile);

const MAX_MANIFEST_BYTES = 64 * 1024;
const GIT_TIMEOUT_MS = 10_000;

export interface ResolveManifestOptions {
  /** If given, the resolved sourceDir must be inside one of these (realpath'd) directories. */
  allowedRoots?: string[];
  /** Override the git binary (tests). Default "git". */
  gitBin?: string;
}

/** True when `child` equals `parent` or lies beneath it. Uses path.relative, never string prefixes. */
export function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  if (path.isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${path.sep}`);
}

async function git(gitBin: string, cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(gitBin, ["-C", cwd, ...args], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
    encoding: "utf8",
  });
  return stdout.trim();
}

function errorText(err: unknown): string {
  if (err instanceof Error) {
    const stderr = (err as { stderr?: unknown }).stderr;
    const text = typeof stderr === "string" && stderr.trim() ? stderr.trim() : err.message;
    return text.slice(0, 300);
  }
  return String(err).slice(0, 300);
}

/** realpath of the longest existing prefix of `target`, with the non-existent remainder appended. */
async function realpathOfExistingPrefix(target: string): Promise<string> {
  const rest: string[] = [];
  let current = target;
  for (;;) {
    try {
      const real = await fs.realpath(current);
      return rest.length === 0 ? real : path.join(real, ...rest.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      const parent = path.dirname(current);
      if (parent === current) throw err;
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

async function statOrNull(p: string): Promise<Stats | null> {
  try {
    return await fs.stat(p);
  } catch {
    return null;
  }
}

async function realpathOrThrow(p: string, message: string, issue: string): Promise<string> {
  try {
    return await fs.realpath(p);
  } catch {
    throw new ManifestError(message, [issue]);
  }
}

function checkHooks(raw: unknown): void {
  if (raw === null || typeof raw !== "object") return;
  const hooks = (raw as { hooks?: unknown }).hooks;
  if (!Array.isArray(hooks)) return;
  const valid = HOOKS as readonly string[];
  const bad = hooks.filter((h) => typeof h !== "string" || !valid.includes(h));
  if (bad.length > 0) {
    const shown = bad.map((h) => JSON.stringify(typeof h === "string" ? h.slice(0, 32) : h) ?? String(h)).join(", ");
    throw new ManifestError(
      `Unknown hook ${shown} in manifest "hooks". Valid hooks are ${valid.join(", ")}; remove or replace the unknown hook.`,
      ["hooks"],
    );
  }
}

export async function resolveManifest(manifestPath: string, opts: ResolveManifestOptions = {}): Promise<TargetManifestResolved> {
  const gitBin = opts.gitBin ?? "git";

  // 1. manifest file
  const realManifest = await realpathOrThrow(
    path.resolve(manifestPath),
    `manifest not found at ${manifestPath}; pass --manifest <path to encore.manifest.json>`,
    "manifestPath",
  );
  const st = await fs.stat(realManifest);
  if (!st.isFile()) {
    throw new ManifestError(`manifest at ${realManifest} is not a regular file; pass --manifest <path to encore.manifest.json>`, [
      "manifestPath",
    ]);
  }
  if (st.size > MAX_MANIFEST_BYTES) {
    throw new ManifestError(
      `manifest at ${realManifest} is ${st.size} bytes, larger than the ${MAX_MANIFEST_BYTES}-byte limit; a manifest is a small declarative file`,
      ["manifestPath"],
    );
  }

  // 2. parse
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(await fs.readFile(realManifest, "utf8"));
  } catch (err) {
    throw new ManifestError(`manifest at ${realManifest} is not valid JSON (${errorText(err)}); fix the syntax and retry`, ["json"]);
  }
  checkHooks(rawJson);
  const manifest: TargetManifest = parseManifest(rawJson);

  // 3. source directory
  const manifestDir = path.dirname(realManifest);
  const sourceDir = await realpathOrThrow(
    path.resolve(manifestDir, manifest.sourceRoot),
    `sourceRoot "${manifest.sourceRoot}" does not exist relative to ${manifestDir}; set sourceRoot to the target directory, relative to the manifest`,
    "sourceRoot",
  );
  const srcStat = await statOrNull(sourceDir);
  if (!srcStat?.isDirectory()) {
    throw new ManifestError(`sourceRoot "${manifest.sourceRoot}" resolves to ${sourceDir}, which is not a directory`, ["sourceRoot"]);
  }

  // 4. repository containment and symlink escapes
  let repoRoot: string;
  try {
    repoRoot = await fs.realpath(await git(gitBin, manifestDir, ["rev-parse", "--show-toplevel"]));
  } catch (err) {
    throw new ManifestError(
      `${manifestDir} is not inside a git repository (${errorText(err)}); run "git init" and commit the target, or point --manifest at a repository checkout`,
      ["sourceRoot"],
    );
  }
  if (!isInside(sourceDir, repoRoot)) {
    throw new ManifestError(
      `sourceRoot resolves to ${sourceDir}, outside the repository ${repoRoot}; keep the target inside the repository that holds the manifest`,
      ["sourceRoot"],
    );
  }

  const declared: Array<[string, string]> = [
    ["entry.worker", manifest.entry.worker],
    ["entry.api", manifest.entry.api],
    ["entry.migrations", manifest.entry.migrations],
    ...manifest.editablePaths.map((p, i): [string, string] => [`editablePaths.${i}`, p]),
    ...manifest.protectedPaths.map((p, i): [string, string] => [`protectedPaths.${i}`, p]),
  ];
  for (const [label, rel] of declared) {
    const real = await realpathOfExistingPrefix(path.resolve(sourceDir, rel));
    if (!isInside(real, sourceDir)) {
      throw new ManifestError(
        `${label} ${rel} resolves to ${real}, outside the target directory ${sourceDir} (symlink escape); remove the symlink or point the path at a real file inside the target`,
        [label],
      );
    }
  }

  const missing = async (label: string, rel: string, kind: "file" | "directory"): Promise<void> => {
    const s = await statOrNull(path.resolve(sourceDir, rel));
    const ok = kind === "file" ? s?.isFile() : s?.isDirectory();
    if (!ok) {
      throw new ManifestError(
        `${label} ${rel} does not exist under ${sourceDir} as a ${kind}; fix the path in the manifest or add the ${kind}`,
        [label],
      );
    }
  };
  await missing("entry.worker", manifest.entry.worker, "file");
  await missing("entry.api", manifest.entry.api, "file");
  await missing("entry.migrations", manifest.entry.migrations, "directory");

  if (opts.allowedRoots) {
    const roots: string[] = [];
    for (const r of opts.allowedRoots) {
      try {
        roots.push(await fs.realpath(r));
      } catch {
        // a root that does not exist cannot contain the target
      }
    }
    if (!roots.some((r) => isInside(sourceDir, r))) {
      throw new ManifestError(
        `target ${sourceDir} is not an approved local repository; add its directory to the allowed roots (ENCORE_ALLOWED_ROOTS) or move the target under one`,
        ["sourceRoot"],
      );
    }
  }

  // 5. pin the revision
  let sourceSha: string;
  if (manifest.sourceRevision === "HEAD") {
    try {
      sourceSha = await git(gitBin, sourceDir, ["rev-parse", "HEAD"]);
    } catch (err) {
      throw new ManifestError(
        `cannot resolve HEAD in ${sourceDir} (${errorText(err)}); commit the target at least once or pin sourceRevision to a commit SHA`,
        ["sourceRevision"],
      );
    }
  } else {
    sourceSha = manifest.sourceRevision;
    try {
      await git(gitBin, sourceDir, ["cat-file", "-e", `${sourceSha}^{commit}`]);
    } catch {
      throw new ManifestError(
        `sourceRevision ${sourceSha} is not a commit in ${sourceDir}; fetch it or set sourceRevision to an existing commit SHA (or "HEAD")`,
        ["sourceRevision"],
      );
    }
  }
  if (!/^[0-9a-f]{40}$/.test(sourceSha)) {
    throw new ManifestError(
      `resolved revision "${sourceSha.slice(0, 64)}" is not a 40-character SHA; pin sourceRevision to a full commit SHA`,
      ["sourceRevision"],
    );
  }

  // 6. digest
  return { manifest, manifestPath: realManifest, sourceDir, sourceSha, digest: sha256(canonicalJson(manifest)) };
}
