import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { LabAdapter, Observation, TargetManifestResolved } from "@encore/contracts";
import { executeCase } from "./case-runner.ts";
import type { CaseServices, TestFaults } from "./case-runner.ts";
import type { LabEvent } from "./events.ts";
import { findRedisBinary } from "./bootstrap.ts";
import { resolveManifest } from "./manifest.ts";
import { reapRegistered } from "./processes.ts";
import { dropDatabase, startPostgres, startRedis, stopPostgres, stopRedis } from "./services.ts";
import type { ServiceHandle } from "./services.ts";

export const ADAPTER_ID = "bullmq-checkout@1" as const;

export interface CheckoutLabOptions {
  /** Default: git toplevel of process.cwd(). */
  repoRoot?: string;
  /** Default: `<repoRoot>/.encore/lab/port-<portBase>`. */
  labRoot?: string;
  /** Default: Number(ENCORE_PORT_BASE ?? 14000). Postgres on +0, Redis on +1. */
  portBase?: number;
  env?: NodeJS.ProcessEnv;
  /** Every lab event of every case, in order per case (feed for the coordinator's event stream). */
  onEvent?: (e: LabEvent) => void;
  /** Test-only fault injection. Never set in qualifying runs. */
  faults?: TestFaults;
  /** Keep per-case databases after evidence was collected (debugging). */
  keepDatabases?: boolean;
  /** Redis server binary; default ENCORE_REDIS_BIN or the pinned cached build. */
  redisBin?: string;
  /** Override the case timeout from the manifest. */
  caseTimeoutMs?: number;
}

export interface CheckoutLab extends LabAdapter {
  /** Connection details of the running shared services, or null before `up`. */
  services(): CaseServices | null;
  readonly labRoot: string;
}

function gitToplevel(cwd: string): string {
  try {
    return execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8", timeout: 10_000 }).trim();
  } catch {
    return cwd;
  }
}

async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

/** Atomic write: temp file then rename. */
async function writeJson(path: string, value: unknown): Promise<void> {
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`);
  await rename(tmp, path);
}

export function createCheckoutLab(opts: CheckoutLabOptions = {}): CheckoutLab {
  const env = opts.env ?? process.env;
  const repoRoot = opts.repoRoot ?? gitToplevel(process.cwd());
  const portBase = opts.portBase ?? Number(env.ENCORE_PORT_BASE ?? 14000);
  const labRoot = opts.labRoot ?? join(repoRoot, ".encore", "lab", `port-${portBase}`);
  const registryDir = join(labRoot, "processes");
  const ownersFile = join(labRoot, "owners.json");
  const runsDir = join(labRoot, "runs");

  let pg: ServiceHandle | null = null;
  let redis: ServiceHandle | null = null;
  let starting: Promise<void> | null = null;
  const manifests = new Map<string, TargetManifestResolved>();
  // Serializes owner/run-file updates inside this process.
  let fileLock: Promise<void> = Promise.resolve();
  const locked = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = fileLock.then(fn, fn);
    fileLock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const startServices = async (): Promise<void> => {
    if (pg && redis) return;
    starting ??= (async () => {
      await mkdir(labRoot, { recursive: true });
      pg = await startPostgres({ labRoot, port: portBase, env });
      const redisBin = env.ENCORE_CI_REDIS_URL
        ? undefined
        : (opts.redisBin ?? (await findRedisBinary({ env, cwd: repoRoot })) ?? undefined);
      redis = await startRedis({ labRoot, port: portBase + 1, env, ...(redisBin ? { redisBin } : {}) });
    })().finally(() => {
      starting = null;
    });
    await starting;
  };

  const services = (): CaseServices | null =>
    pg && redis ? { pgAdminUrl: pg.url, redisUrl: redis.url, versions: { postgres: pg.version, redis: redis.version } } : null;

  const up: LabAdapter["up"] = async ({ runId, manifest }) => {
    await startServices();
    manifests.set(runId, manifest);
    await locked(async () => {
      const owners = await readJson<string[]>(ownersFile, []);
      if (!owners.includes(runId)) owners.push(runId);
      await writeJson(ownersFile, owners);
    });
    const s = services()!;
    return {
      services: {
        postgres: s.pgAdminUrl,
        redis: s.redisUrl,
        postgresVersion: s.versions.postgres ?? "unknown",
        redisVersion: s.versions.redis ?? "unknown",
      },
    };
  };

  const rememberDatabase = (runId: string, name: string): Promise<void> =>
    locked(async () => {
      await mkdir(runsDir, { recursive: true });
      const file = join(runsDir, `${runId}.json`);
      const dbs = await readJson<string[]>(file, []);
      if (!dbs.includes(name)) dbs.push(name);
      await writeJson(file, dbs);
    });

  const runCase: LabAdapter["runCase"] = async (o): Promise<Observation> => {
    let resolved = manifests.get(o.runId);
    if (!resolved) {
      resolved = await resolveManifest(join(o.sourceDir, "encore.manifest.json"));
      await up({ runId: o.runId, manifest: resolved });
    }
    await startServices();
    return executeCase({
      runId: o.runId,
      caseRecord: o.caseRecord,
      kind: o.kind,
      sourceDir: o.sourceDir,
      artifactDir: o.artifactDir,
      services: services()!,
      manifest: resolved.manifest,
      adapterVersion: ADAPTER_ID,
      registryDir,
      onDatabase: (name) => rememberDatabase(o.runId, name),
      ...(opts.caseTimeoutMs !== undefined ? { timeoutMs: opts.caseTimeoutMs } : {}),
      ...(o.signal ? { signal: o.signal } : {}),
      ...(opts.onEvent ? { onEvent: opts.onEvent } : {}),
      ...(opts.faults ? { faults: opts.faults } : {}),
      ...(opts.keepDatabases ? { keepDatabase: true } : {}),
    });
  };

  const down: LabAdapter["down"] = async ({ runId }) => {
    const removed: string[] = [];
    if (existsSync(registryDir)) {
      for (const r of await reapRegistered(registryDir, { runId })) removed.push(`process ${r}`);
    }
    const runFile = join(runsDir, `${runId}.json`);
    const dbs = await readJson<string[]>(runFile, []);
    const remaining = await locked(async () => {
      const owners = (await readJson<string[]>(ownersFile, [])).filter((r) => r !== runId);
      if (existsSync(labRoot)) await writeJson(ownersFile, owners);
      return owners;
    });
    // Leftover case databases need a running server; reuse ours if it is up.
    if (dbs.length > 0) {
      try {
        await startServices();
        for (const name of dbs) {
          await dropDatabase(pg!.url, name)
            .then(() => removed.push(`database ${name}`))
            .catch(() => undefined);
        }
        if (existsSync(runFile)) await writeJson(runFile, []);
      } catch {
        // services unavailable: databases stay for manual inspection
      }
    }
    manifests.delete(runId);
    if (remaining.length === 0) {
      if (pg?.owned && (await stopPostgres(pg).catch(() => false))) removed.push(`postgres ${pg.url}`);
      if (redis?.owned && (await stopRedis(redis).catch(() => false))) removed.push(`redis ${redis.url}`);
      pg = null;
      redis = null;
    }
    return { removed };
  };

  return { adapterId: ADAPTER_ID, up, runCase, down, services, labRoot };
}
