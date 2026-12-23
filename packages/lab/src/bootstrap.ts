import { execFile } from "node:child_process";
import { access, constants, mkdir, stat } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const REDIS_VERSION = "8.12.2";
export const POSTGRES_MAJOR = 17;

/** Runs `fn` with `process.stdout.write` sent to stderr, so stray progress text cannot corrupt machine-readable stdout. */
export async function withStdoutRedirectedToStderr<T>(fn: () => Promise<T>): Promise<T> {
  const original = process.stdout.write;
  process.stdout.write = process.stderr.write.bind(process.stderr);
  try {
    return await fn();
  } finally {
    process.stdout.write = original;
  }
}

export interface Prereq {
  name: "postgres" | "redis";
  ok: boolean;
  path: string | null;
  version: string | null;
  detail: string;
  fix: string | null;
}

const PG_TOOLS = ["initdb", "pg_ctl", "postgres"] as const;

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    const s = await stat(path);
    if (!s.isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function dirHasPgTools(dir: string): Promise<boolean> {
  for (const tool of PG_TOOLS) {
    if (!(await isExecutableFile(join(dir, tool)))) return false;
  }
  return true;
}

/** Directory holding initdb, pg_ctl and postgres: `ENCORE_PG_BIN` first, then every PATH entry. */
export async function findPgBin(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const explicit = env.ENCORE_PG_BIN;
  if (explicit && (await dirHasPgTools(explicit))) return explicit;
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir && (await dirHasPgTools(dir))) return dir;
  }
  return null;
}

/** Main checkout of a (possibly linked) worktree: parent of the common git dir. Null outside Git. */
async function mainCheckout(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, timeout: 10_000 });
    const common = stdout.trim();
    return common ? dirname(common) : null;
  } catch {
    return null;
  }
}

const redisCacheDir = (root: string): string => join(root, ".encore", "cache", "redis-binaries");
const cachedRedisPath = (root: string): string => join(redisCacheDir(root), REDIS_VERSION, "redis-server");

/** `ENCORE_REDIS_BIN`, then the cache under `cwd`, then the cache of the main checkout. A build goes into the cache under `cwd`. */
export async function findRedisBinary(opts: { env?: NodeJS.ProcessEnv; cwd?: string; build?: boolean } = {}): Promise<string | null> {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const explicit = env.ENCORE_REDIS_BIN;
  if (explicit && (await isExecutableFile(explicit))) return explicit;

  const local = cachedRedisPath(cwd);
  if (await isExecutableFile(local)) return local;

  const main = await mainCheckout(cwd);
  if (main) {
    const shared = cachedRedisPath(main);
    if (await isExecutableFile(shared)) return shared;
  }

  if (opts.build) {
    // Builds Redis from source (slow). Pin the version before the module reads its config.
    if (!env.REDISMS_VERSION) process.env.REDISMS_VERSION = REDIS_VERSION;
    const mod = await import("redis-memory-server/lib/util/RedisBinary.js");
    // CommonJS interop: the class may sit on `default` or on `default.default`.
    type Bin = { getPath(o: { version: string; downloadDir: string }): Promise<string> };
    const d = mod.default as unknown as Bin & { default?: Bin };
    // The library writes `<downloadDir>/<version>/redis-server`, which is where the lookup above finds it next time.
    const downloadDir = redisCacheDir(cwd);
    await mkdir(downloadDir, { recursive: true });
    const path = await (d.default ?? d).getPath({ version: REDIS_VERSION, downloadDir });
    return path || null;
  }
  return null;
}

async function versionOf(bin: string): Promise<string> {
  const { stdout } = await execFileAsync(bin, ["--version"], { timeout: 15_000 });
  return stdout.trim();
}

export async function checkPrerequisites(opts: { env?: NodeJS.ProcessEnv; cwd?: string; build?: boolean } = {}): Promise<Prereq[]> {
  const env = opts.env ?? process.env;
  const out: Prereq[] = [];

  const pgDir = await findPgBin(env);
  if (!pgDir) {
    out.push({
      name: "postgres",
      ok: false,
      path: null,
      version: null,
      detail: "initdb, pg_ctl and postgres were not found on PATH or in ENCORE_PG_BIN",
      fix: "brew install postgresql@17, then add its bin directory to PATH or set ENCORE_PG_BIN to it",
    });
  } else {
    try {
      const version = await versionOf(join(pgDir, "postgres"));
      const ok = version.startsWith(`postgres (PostgreSQL) ${POSTGRES_MAJOR}.`);
      out.push({
        name: "postgres",
        ok,
        path: pgDir,
        version,
        detail: ok ? `found in ${pgDir}` : `found in ${pgDir} but it is not PostgreSQL ${POSTGRES_MAJOR}`,
        fix: ok ? null : `brew install postgresql@${POSTGRES_MAJOR}, then set ENCORE_PG_BIN to its bin directory`,
      });
    } catch (err) {
      out.push({
        name: "postgres",
        ok: false,
        path: pgDir,
        version: null,
        detail: `postgres --version failed: ${err instanceof Error ? err.message : String(err)}`,
        fix: "reinstall Postgres 17 (brew reinstall postgresql@17) or point ENCORE_PG_BIN at a working installation",
      });
    }
  }

  let redis: string | null = null;
  let buildError: string | null = null;
  try {
    redis = await findRedisBinary({ env, ...(opts.cwd ? { cwd: opts.cwd } : {}), build: opts.build === true });
  } catch (err) {
    buildError = err instanceof Error ? err.message : String(err);
  }
  if (!redis) {
    out.push({
      name: "redis",
      ok: false,
      path: null,
      version: null,
      detail: buildError ? `building Redis ${REDIS_VERSION} failed: ${buildError}` : `no Redis ${REDIS_VERSION} binary found`,
      fix: `set ENCORE_REDIS_BIN to a Redis ${REDIS_VERSION} redis-server, or run node ops/bootstrap.ts --build-redis to build it from source (slow)`,
    });
  } else {
    try {
      const version = await versionOf(redis);
      const ok = version.includes(`v=${REDIS_VERSION}`);
      out.push({
        name: "redis",
        ok,
        path: redis,
        version,
        detail: ok ? `found at ${redis}` : `found at ${redis} but it is not Redis ${REDIS_VERSION}`,
        fix: ok ? null : `set ENCORE_REDIS_BIN to a Redis ${REDIS_VERSION} redis-server`,
      });
    } catch (err) {
      out.push({
        name: "redis",
        ok: false,
        path: redis,
        version: null,
        detail: `redis-server --version failed: ${err instanceof Error ? err.message : String(err)}`,
        fix: `set ENCORE_REDIS_BIN to a working Redis ${REDIS_VERSION} redis-server`,
      });
    }
  }
  return out;
}
