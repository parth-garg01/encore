import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { Sha } from "@encore/contracts";
import type { RevisionTarget } from "./sonar.ts";

/** Persistent record of revisions whose SonarQube analysis was still pending, keyed by SHA. */
export interface PendingStore {
  list(): Promise<RevisionTarget[]>;
  put(t: RevisionTarget): Promise<void>;
  remove(sha: string): Promise<void>;
}

/** Write a file atomically: temp file in the same directory, then rename over the target. */
export function writeFileAtomic(filePath: string, data: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, data, "utf8");
  renameSync(tmp, filePath);
}

function normalize(t: RevisionTarget): RevisionTarget {
  return {
    sha: t.sha,
    branch: t.branch ?? null,
    pullRequest: t.pullRequest ?? null,
    ceTaskId: t.ceTaskId ?? null,
  };
}

export function createMemoryPendingStore(): PendingStore {
  const map = new Map<string, RevisionTarget>();
  return {
    async list() {
      return [...map.values()].map(normalize);
    },
    async put(t) {
      map.set(t.sha, normalize(t));
    },
    async remove(sha) {
      map.delete(sha);
    },
  };
}

function optString(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function readTargets(filePath: string): Map<string, RevisionTarget> {
  const out = new Map<string, RevisionTarget>();
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return out;
    throw e;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A torn or corrupt file must not wedge the controller; treat it as empty.
    return out;
  }
  const targets = (parsed as { targets?: unknown } | null)?.targets;
  if (!Array.isArray(targets)) return out;
  for (const item of targets) {
    if (typeof item !== "object" || item === null) continue;
    const r = item as Record<string, unknown>;
    if (typeof r.sha !== "string" || !Sha.safeParse(r.sha).success) continue;
    out.set(r.sha, { sha: r.sha, branch: optString(r.branch), pullRequest: optString(r.pullRequest), ceTaskId: optString(r.ceTaskId) });
  }
  return out;
}

/** JSON file store: atomic writes (tmp + rename), survives restarts, keyed by SHA. Operations are serialized per instance. */
export function createFilePendingStore(filePath: string): PendingStore {
  let chain: Promise<unknown> = Promise.resolve();
  function serial<T>(fn: () => T): Promise<T> {
    const next = chain.then(fn, fn);
    chain = next.catch(() => undefined);
    return next;
  }
  function save(map: Map<string, RevisionTarget>): void {
    writeFileAtomic(filePath, `${JSON.stringify({ schema: "encore/pending-gates/1", targets: [...map.values()] }, null, 2)}\n`);
  }
  return {
    list: () => serial(() => [...readTargets(filePath).values()]),
    put: (t) =>
      serial(() => {
        const map = readTargets(filePath);
        map.set(t.sha, normalize(t));
        save(map);
      }),
    remove: (sha) =>
      serial(() => {
        const map = readTargets(filePath);
        if (map.delete(sha)) save(map);
      }),
  };
}
