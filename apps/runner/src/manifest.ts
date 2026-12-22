import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { canonicalJson, parseManifest, sha256 } from "@encore/contracts";
import type { TargetManifestResolved } from "@encore/contracts";
import { ConfigError } from "./errors.ts";
import { repoRoot } from "./paths.ts";

/** <repo>/examples/checkout/encore.manifest.json when present, else the frozen contract fixture. */
export function defaultManifestPath(_target = "checkout", root: string = repoRoot()): string {
  const example = join(root, "examples", "checkout", "encore.manifest.json");
  return existsSync(example) ? example : join(root, "packages", "contracts", "fixtures", "manifest.checkout.json");
}

function insideOrSame(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

/**
 * Read, validate and pin a manifest. Used when @encore/lab provides no `resolveManifest`.
 * The source root must stay inside the repository (symlink escapes are refused).
 */
export function resolveManifestLocal(path: string, root: string = repoRoot()): TargetManifestResolved {
  const manifestPath = resolve(path);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (err) {
    throw new ConfigError(`cannot read manifest ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const manifest = parseManifest(raw);
  let sourceDir: string;
  try {
    sourceDir = realpathSync(resolve(dirname(manifestPath), manifest.sourceRoot));
  } catch {
    throw new ConfigError(`manifest sourceRoot ${manifest.sourceRoot} does not exist`);
  }
  if (!insideOrSame(realpathSync(root), sourceDir))
    throw new ConfigError(`manifest sourceRoot resolves outside the repository: ${sourceDir}`);
  let sourceSha: string;
  if (manifest.sourceRevision === "HEAD") {
    try {
      sourceSha = execFileSync("git", ["-C", sourceDir, "rev-parse", "HEAD"], { encoding: "utf8", timeout: 10_000 }).trim();
    } catch (err) {
      throw new ConfigError(`cannot resolve HEAD of ${sourceDir}: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
    }
  } else {
    sourceSha = manifest.sourceRevision;
  }
  return { manifest, manifestPath, sourceDir, sourceSha, digest: sha256(canonicalJson(manifest)) };
}
