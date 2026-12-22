import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import { Redis } from "ioredis";
import { findPgBin } from "./bootstrap.ts";
import { commandLine, pidAlive, waitForPidGone } from "./processes.ts";

const execFileAsync = promisify(execFile);

export interface ServiceHandle {
  kind: "postgres" | "redis";
  url: string;
  port: number | null;
  owned: boolean;
  dataDir: string | null;
  pid: number | null;
  version: string;
}

export interface StartOptions {
  labRoot: string;
  port: number;
  env?: NodeJS.ProcessEnv;
}

const LOOPBACK = "127.0.0.1";

/** Bounded poll: `fn` returns null until the value is ready. Throws `timed out waiting for <what>`. */
export async function waitFor<T>(fn: () => Promise<T | null>, o: { timeoutMs: number; intervalMs?: number; what: string }): Promise<T> {
  const deadline = Date.now() + o.timeoutMs;
  const interval = o.intervalMs ?? 100;
  for (;;) {
    const v = await fn();
    if (v !== null) return v;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${o.what}`);
    await new Promise((r) => setTimeout(r, interval));
  }
}

/** Ask the OS for a free loopback port. */
export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, LOOPBACK, () => {
      const addr = srv.address();
      if (addr === null || typeof addr === "string") {
        srv.close();
        reject(new Error("could not read the assigned port"));
        return;
      }
      srv.close(() => resolve(addr.port));
    });
  });
}

async function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, LOOPBACK, () => srv.close(() => resolve(true)));
  });
}

/** `lab_` plus lowercase [a-z0-9_] only, at most 63 characters, with a short hash so truncation stays unique. */
export function databaseName(parts: string[]): string {
  const hash = createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 8);
  const base = parts
    .join("_")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");
  const prefix = "lab_";
  const room = 63 - prefix.length - 1 - hash.length;
  const trimmed = base.slice(0, room).replace(/_$/, "");
  return trimmed === "" ? `${prefix}${hash}` : `${prefix}${trimmed}_${hash}`;
}

// ---------------------------------------------------------------- Postgres

async function withPg<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000 });
  client.on("error", () => {
    // Surfaced through the pending query; do not crash on idle-connection errors.
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function pgVersion(url: string): Promise<string> {
  return withPg(url, async (c) => {
    const r = await c.query<{ server_version: string }>("SHOW server_version");
    return r.rows[0]?.server_version ?? "unknown";
  });
}

function pgEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!k.startsWith("PG")) env[k] = v;
  return env;
}

async function resolvePgBin(o: { pgBin?: string; env?: NodeJS.ProcessEnv }): Promise<string> {
  if (o.pgBin) return o.pgBin;
  const found = await findPgBin(o.env ?? process.env);
  if (!found) throw new Error("PostgreSQL binaries (initdb, pg_ctl, postgres) not found; set ENCORE_PG_BIN or put them on PATH");
  return found;
}

const pgBins = new Map<string, string>();

function pgUrl(port: number): string {
  return `postgres://encore@${LOOPBACK}:${port}/postgres`;
}

async function pgCtlRunning(pgCtl: string, dataDir: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    await execFileAsync(pgCtl, ["-D", dataDir, "status"], { env, timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
}

async function readPostmasterPid(dataDir: string): Promise<number | null> {
  try {
    const first = (await readFile(join(dataDir, "postmaster.pid"), "utf8")).split("\n")[0]?.trim() ?? "";
    const pid = Number(first);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

async function runLogged(file: string, args: string[], logPath: string, env: NodeJS.ProcessEnv): Promise<void> {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, { env, timeout: 120_000 });
    await writeFile(logPath, `${stdout}${stderr}`);
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const text = `${e.stdout ?? ""}${e.stderr ?? ""}${e.message ?? ""}`;
    await writeFile(logPath, text);
    throw new Error(`${file} failed (see ${logPath}): ${text.trim().slice(-500)}`, { cause: err });
  }
}

export async function startPostgres(o: StartOptions & { pgBin?: string }): Promise<ServiceHandle> {
  const env = o.env ?? process.env;
  const ci = env.ENCORE_CI_PG_URL;
  if (ci) {
    const version = await pgVersion(ci).catch(() => "unknown");
    const port = Number(new URL(ci).port) || null;
    return { kind: "postgres", url: ci, port, owned: false, dataDir: null, pid: null, version };
  }

  const bin = await resolvePgBin({ ...(o.pgBin ? { pgBin: o.pgBin } : {}), env });
  const childEnv = pgEnv(env);
  const dataDir = join(o.labRoot, "pg");
  const logPath = join(o.labRoot, "pg.log");
  const pgCtl = join(bin, "pg_ctl");
  await mkdir(o.labRoot, { recursive: true });

  let fresh = false;
  try {
    await readFile(join(dataDir, "PG_VERSION"), "utf8");
  } catch {
    fresh = true;
  }
  if (fresh) {
    await rm(dataDir, { recursive: true, force: true });
    await runLogged(
      join(bin, "initdb"),
      ["-D", dataDir, "-U", "encore", "-A", "trust", "-E", "UTF8", "--no-locale"],
      join(o.labRoot, "pg-initdb.log"),
      childEnv,
    );
    await appendFile(
      join(dataDir, "postgresql.conf"),
      ["", "listen_addresses = '127.0.0.1'", "unix_socket_directories = ''", "fsync = off", "max_connections = 200", ""].join("\n"),
    );
  }

  const url = pgUrl(o.port);
  if (await pgCtlRunning(pgCtl, dataDir, childEnv)) {
    const reusable = await pgVersion(url).then(
      () => true,
      () => false,
    );
    if (reusable) {
      pgBins.set(dataDir, bin);
      return {
        kind: "postgres",
        url,
        port: o.port,
        owned: true,
        dataDir,
        pid: await readPostmasterPid(dataDir),
        version: await pgVersion(url),
      };
    }
    // Our own cluster, running on another port: restart it on the requested one.
    await execFileAsync(pgCtl, ["-D", dataDir, "-m", "fast", "-w", "-t", "30", "stop"], { env: childEnv, timeout: 60_000 });
  }

  if (!(await portIsFree(o.port))) throw new Error(`port ${o.port} is already in use; refusing to start Postgres on it`);
  try {
    await execFileAsync(pgCtl, ["-D", dataDir, "-l", logPath, "-o", `-p ${o.port}`, "-w", "-t", "30", "start"], {
      env: childEnv,
      timeout: 60_000,
    });
  } catch (err) {
    const tail = await readFile(logPath, "utf8").then(
      (t) => t.slice(-500),
      () => "",
    );
    throw new Error(`pg_ctl start failed: ${(err as Error).message}\n${tail}`, { cause: err });
  }
  pgBins.set(dataDir, bin);
  return {
    kind: "postgres",
    url,
    port: o.port,
    owned: true,
    dataDir,
    pid: await readPostmasterPid(dataDir),
    version: await pgVersion(url),
  };
}

export async function stopPostgres(h: ServiceHandle): Promise<boolean> {
  if (h.kind !== "postgres" || !h.owned || h.dataDir === null) return false;
  const bin = pgBins.get(h.dataDir) ?? (await resolvePgBin({}));
  const env = pgEnv(process.env);
  const pgCtl = join(bin, "pg_ctl");
  if (!(await pgCtlRunning(pgCtl, h.dataDir, env))) return true;
  await execFileAsync(pgCtl, ["-D", h.dataDir, "-m", "fast", "-w", "-t", "30", "stop"], { env, timeout: 60_000 });
  return !(await pgCtlRunning(pgCtl, h.dataDir, env));
}

function assertDbName(name: string): void {
  if (!/^[a-z0-9_]{1,63}$/.test(name)) throw new Error(`invalid database name: ${JSON.stringify(name)}`);
}

export async function createDatabase(adminUrl: string, name: string): Promise<string> {
  assertDbName(name);
  await withPg(adminUrl, (c) => c.query(`CREATE DATABASE "${name}"`));
  const u = new URL(adminUrl);
  u.pathname = `/${name}`;
  return u.toString();
}

export async function dropDatabase(adminUrl: string, name: string): Promise<void> {
  assertDbName(name);
  await withPg(adminUrl, (c) => c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
}

export async function listDatabases(adminUrl: string, prefix: string): Promise<string[]> {
  const pattern = `${prefix.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
  return withPg(adminUrl, async (c) => {
    const r = await c.query<{ datname: string }>("SELECT datname FROM pg_database WHERE datname LIKE $1 ORDER BY datname", [pattern]);
    return r.rows.map((row) => row.datname);
  });
}

// ------------------------------------------------------------------- Redis

async function withRedis<T>(target: string | number, fn: (r: Redis) => Promise<T>): Promise<T> {
  const opts = { lazyConnect: true, connectTimeout: 2000, maxRetriesPerRequest: 0, retryStrategy: () => null, enableOfflineQueue: false };
  const r = typeof target === "number" ? new Redis({ host: LOOPBACK, port: target, ...opts }) : new Redis(target, opts);
  r.on("error", () => {
    // Reported through the rejected command.
  });
  try {
    await r.connect();
    return await fn(r);
  } finally {
    r.disconnect();
  }
}

async function redisPing(target: string | number): Promise<boolean> {
  try {
    return (await withRedis(target, (r) => r.ping())) === "PONG";
  } catch {
    return false;
  }
}

async function redisVersion(target: string | number): Promise<string> {
  const info = await withRedis(target, (r) => r.info("server"));
  return /^redis_version:(.+)$/m.exec(info)?.[1]?.trim() ?? "unknown";
}

async function ownsRedisPid(pid: number, port: number): Promise<boolean> {
  if (!pidAlive(pid)) return false;
  const args = await commandLine(pid);
  return args !== null && args.includes("redis-server") && args.includes(`:${port}`);
}

async function readPid(file: string): Promise<number | null> {
  try {
    const n = Number((await readFile(file, "utf8")).trim());
    return Number.isInteger(n) && n > 1 ? n : null;
  } catch {
    return null;
  }
}

export async function startRedis(o: StartOptions & { redisBin?: string }): Promise<ServiceHandle> {
  const env = o.env ?? process.env;
  const ci = env.ENCORE_CI_REDIS_URL;
  if (ci) {
    const version = await redisVersion(ci).catch(() => "unknown");
    const port = Number(new URL(ci).port) || null;
    return { kind: "redis", url: ci, port, owned: false, dataDir: null, pid: null, version };
  }

  const dir = join(o.labRoot, "redis");
  const pidFile = join(dir, "redis.pid");
  const url = `redis://${LOOPBACK}:${o.port}`;
  await mkdir(dir, { recursive: true });

  const existing = await readPid(pidFile);
  if (existing !== null && (await ownsRedisPid(existing, o.port)) && (await redisPing(o.port))) {
    return { kind: "redis", url, port: o.port, owned: true, dataDir: dir, pid: existing, version: await redisVersion(o.port) };
  }

  const bin = o.redisBin ?? env.ENCORE_REDIS_BIN;
  if (!bin) throw new Error("no Redis binary given; pass redisBin or set ENCORE_REDIS_BIN");
  if (!(await portIsFree(o.port))) throw new Error(`port ${o.port} is already in use; refusing to start Redis on it`);
  await rm(pidFile, { force: true });

  const logFile = join(dir, "redis.log");
  const child = spawn(
    bin,
    [
      "--port",
      String(o.port),
      "--bind",
      LOOPBACK,
      "--save",
      "",
      "--appendonly",
      "no",
      "--dir",
      dir,
      "--pidfile",
      pidFile,
      "--logfile",
      logFile,
      "--daemonize",
      "no",
      "--protected-mode",
      "yes",
    ],
    {
      cwd: dir,
      detached: true,
      stdio: "ignore",
      env: { ...(env.PATH ? { PATH: env.PATH } : {}), ...(env.HOME ? { HOME: env.HOME } : {}) },
    },
  );
  const state: { error: Error | null; exit: string | null } = { error: null, exit: null };
  child.once("error", (e) => {
    state.error = e;
  });
  child.once("exit", (code, signal) => {
    state.exit = `exited early (code ${String(code)}, signal ${String(signal)})`;
  });
  child.unref();
  const pid = child.pid;
  if (pid === undefined) throw new Error(`failed to start ${bin}: ${state.error?.message ?? "unknown error"}`);

  try {
    await waitFor(
      async () => {
        if (state.error || state.exit) {
          const tail = await readFile(logFile, "utf8").then(
            (t) => t.slice(-500),
            () => "",
          );
          throw new Error(`redis-server ${state.error?.message ?? state.exit ?? "failed"}\n${tail}`);
        }
        return (await redisPing(o.port)) ? true : null;
      },
      { timeoutMs: 15_000, intervalMs: 50, what: `redis on port ${o.port}` },
    );
  } catch (err) {
    if (!state.exit && (await ownsRedisPid(pid, o.port))) child.kill("SIGKILL");
    throw err;
  }
  await writeFile(join(dir, "owner.json"), JSON.stringify({ pid, port: o.port, startedAt: new Date().toISOString(), bin }, null, 2));
  return { kind: "redis", url, port: o.port, owned: true, dataDir: dir, pid, version: await redisVersion(o.port) };
}

export async function stopRedis(h: ServiceHandle): Promise<boolean> {
  if (h.kind !== "redis" || !h.owned || h.port === null) return false;
  const port = h.port;
  const pid = h.pid ?? (h.dataDir ? await readPid(join(h.dataDir, "redis.pid")) : null);
  if (pid === null) return false;
  if (!pidAlive(pid)) return true;
  if (!(await ownsRedisPid(pid, port))) return false;

  try {
    await withRedis(port, (r) => r.call("SHUTDOWN", "NOSAVE"));
  } catch {
    // Redis closes the connection while shutting down, which rejects the command.
  }
  if (await waitForPidGone(pid, 10_000)) return true;
  if (await ownsRedisPid(pid, port)) process.kill(pid, "SIGKILL");
  return waitForPidGone(pid, 5000);
}
