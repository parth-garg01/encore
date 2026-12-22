// Reads one run for verification or export without writing to it: the SQLite store is opened from a private copy,
// because opening a WAL database can create or change files next to it.
import { copyFileSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { Observation, RunId, canonicalJson, parseRecord, sha256 } from "@encore/contracts";
import type { RunSnapshot } from "@encore/contracts";
import { listRunDirs, openRunStore } from "@encore/state";
import type { JournalEntry } from "@encore/state";

export type Json = Record<string, unknown>;

export interface StoredCheckpoint {
  generation: number;
  digest: string;
}

export interface ObservationFile {
  /** Relative to the run directory, with forward slashes. */
  path: string;
  dir: string;
  /** Set for files under repairs/<candidate>/replay/<attempt>/. */
  candidateId: string | null;
  observation: Observation;
}

export interface LoadedRun {
  runDir: string;
  snapshot: RunSnapshot;
  counters: Record<string, number>;
  journal: JournalEntry[];
  checkpoints: StoredCheckpoint[];
  lease: { host: string; expiresAt: number } | null;
  manifest: Json;
  observationFiles: ObservationFile[];
}

export class EvidenceError extends Error {
  override name = "EvidenceError";
}

export const toPosix = (p: string): string => p.split(sep).join("/");
export const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
export const digestFile = (path: string): string => sha256(readFileSync(path));
export const isObject = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);

export function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

/** Absolute path of a regular file inside the run directory, or null (missing, traversal, symlink escape). */
export function insideRun(runDir: string, relPath: string): string | null {
  const root = realpathSync(runDir);
  const full = resolve(root, relPath);
  if (!full.startsWith(root + sep) || !existsSync(full) || !lstatSync(full).isFile()) return null;
  const real = realpathSync(full);
  return real.startsWith(root + sep) ? real : null;
}

export function resolveRunDir(runsRoot: string, run: string): string {
  if (run === "latest") {
    const last = listRunDirs(runsRoot).at(-1);
    if (last === undefined) throw new EvidenceError(`no runs in ${runsRoot}`);
    return last;
  }
  if (!RunId.safeParse(run).success) throw new EvidenceError(`invalid run ID ${JSON.stringify(run.slice(0, 80))}`);
  const dir = join(runsRoot, run);
  if (!existsSync(join(dir, "state.sqlite"))) throw new EvidenceError(`run ${run} not found in ${runsRoot}`);
  return dir;
}

function listObservationFiles(runDir: string): ObservationFile[] {
  const out: ObservationFile[] = [];
  const subdirs = (dir: string): string[] =>
    existsSync(dir)
      ? readdirSync(dir, { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => e.name)
          .sort()
      : [];
  const add = (dir: string, candidateId: string | null): void => {
    // Extra replays of a candidate may have their own directories; exec/ and logs/ belong to one execution.
    if (candidateId !== null) for (const d of subdirs(dir)) if (d !== "exec" && d !== "logs") add(join(dir, d), candidateId);
    for (const name of readdirSync(dir).sort()) {
      if (!/^observation-(control|exercise|replay)-\d+\.json$/.test(name)) continue;
      const path = toPosix(relative(runDir, join(dir, name)));
      try {
        out.push({ path, dir, candidateId, observation: parseRecord(Observation, readJson(join(dir, name))) });
      } catch (err) {
        throw new EvidenceError(`${path} is not a valid observation: ${errText(err)}`);
      }
    }
  };
  for (const c of subdirs(join(runDir, "cases"))) add(join(runDir, "cases", c), null);
  for (const c of subdirs(join(runDir, "repairs")))
    for (const attempt of subdirs(join(runDir, "repairs", c, "replay"))) add(join(runDir, "repairs", c, "replay", attempt), c);
  return out;
}

export function loadRun(runDirInput: string): LoadedRun {
  const runDir = realpathSync(runDirInput);
  const copy = mkdtempSync(join(tmpdir(), "encore-evidence-"));
  try {
    for (const name of ["state.sqlite", "state.sqlite-wal"])
      if (existsSync(join(runDir, name))) copyFileSync(join(runDir, name), join(copy, name));
    const store = openRunStore(copy, { readOnly: true });
    try {
      const lease = store.lease.current();
      const manifest = readJson(join(runDir, "manifest.json"));
      if (!isObject(manifest)) throw new EvidenceError("manifest.json is not an object");
      return {
        runDir,
        snapshot: store.snapshot(),
        counters: store.counters.get(),
        journal: store.journal.list(),
        checkpoints: store.checkpoints.list().map(({ generation, digest }) => ({ generation, digest })),
        lease: lease ? { host: lease.host, expiresAt: lease.expiresAt } : null,
        manifest,
        observationFiles: listObservationFiles(runDir),
      };
    } finally {
      store.close();
    }
  } catch (err) {
    if (err instanceof EvidenceError) throw err;
    throw new EvidenceError(`cannot read the run: ${errText(err)}`);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

export const same = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b);
