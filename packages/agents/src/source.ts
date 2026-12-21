import { closeSync, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { SourceAccessError } from "./types.ts";

export interface ReadApprovedSourceOptions {
  sourceDir: string;
  relPath: string;
  /** Exact file paths or directory prefixes, relative to sourceDir. */
  allow: string[];
  maxBytes?: number;
}

export interface ApprovedSource {
  path: string;
  content: string;
  truncated: boolean;
}

function normalizeRel(p: string): string {
  return p
    .replace(/\\/g, "/")
    .split("/")
    .filter((seg) => seg !== "" && seg !== ".")
    .join("/");
}

/** Read one allow-listed source file. Refuses `..`, absolute paths, anything outside `allow`, and symlinks that leave sourceDir. */
export function readApprovedSource(options: ReadApprovedSourceOptions): ApprovedSource {
  const maxBytes = options.maxBytes ?? 16384;
  const { relPath } = options;
  if (typeof relPath !== "string" || relPath.length === 0 || relPath.includes("\0")) throw new SourceAccessError("invalid source path");
  if (relPath.startsWith("/") || relPath.startsWith("\\") || /^[A-Za-z]:/.test(relPath))
    throw new SourceAccessError("absolute source path refused");
  if (
    relPath
      .replace(/\\/g, "/")
      .split("/")
      .some((seg) => seg === "..") ||
    relPath.includes("..")
  ) {
    throw new SourceAccessError("path traversal refused");
  }
  const rel = normalizeRel(relPath);
  if (rel === "") throw new SourceAccessError("invalid source path");

  const allowed = options.allow.map(normalizeRel).filter((a) => a !== "");
  if (!allowed.some((a) => rel === a || rel.startsWith(`${a}/`))) throw new SourceAccessError(`path is not approved for reading: ${rel}`);

  let root: string;
  let real: string;
  try {
    root = realpathSync(options.sourceDir);
    real = realpathSync(join(root, rel));
  } catch {
    throw new SourceAccessError(`source file not found: ${rel}`);
  }
  if (real !== root && !real.startsWith(root.endsWith(sep) ? root : root + sep))
    throw new SourceAccessError("path resolves outside the source directory");
  if (!statSync(real).isFile()) throw new SourceAccessError(`not a regular file: ${rel}`);

  const fd = openSync(real, "r");
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const n = readSync(fd, buffer, offset, length - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    return { path: rel, content: buffer.subarray(0, offset).toString("utf8"), truncated: size > maxBytes };
  } finally {
    closeSync(fd);
  }
}
