import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findPgBin, findRedisBinary } from "../src/bootstrap.ts";
import { killVerified, pidAlive, reapRegistered, spawnManaged, stopManaged, verifyIdentity } from "../src/processes.ts";
import type { Labels, ManagedProcess } from "../src/processes.ts";
import {
  createDatabase,
  databaseName,
  dropDatabase,
  freePort,
  listDatabases,
  startPostgres,
  startRedis,
  stopPostgres,
  stopRedis,
  waitFor,
} from "../src/services.ts";
import type { ServiceHandle } from "../src/services.ts";

const execFileAsync = promisify(execFile);
const repoRoot = resolve(import.meta.dirname, "..", "..", "..");
const suffix = randomBytes(4).toString("hex");
const labRoot = join(repoRoot, ".encore", "test-lab", `services-${suffix}`);
const labPrefix = `svc-test-${suffix}`;
const base = Number(process.env.ENCORE_PORT_BASE ?? 16000);
const pgPort = base + 10;
const redisPort = base + 11;

// CI-provided servers would make these tests skip the very code under test.
const ownEnv: NodeJS.ProcessEnv = { ...process.env };
delete ownEnv.ENCORE_CI_PG_URL;
delete ownEnv.ENCORE_CI_REDIS_URL;

const managed: ManagedProcess[] = [];
const strays: number[] = [];
let pgHandle: ServiceHandle | null = null;
let redisHandle: ServiceHandle | null = null;

function labels(n: string, role: Labels["role"] = "worker"): Labels {
  return { runId: `${labPrefix}-run`, caseId: `case-${n}`, labId: `${labPrefix}-${n}`, role };
}

function track(p: ManagedProcess): ManagedProcess {
  managed.push(p);
  return p;
}

async function portOpen(port: number): Promise<boolean> {
  return new Promise((res) => {
    const s = connect({ host: "127.0.0.1", port });
    s.once("connect", () => {
      s.destroy();
      res(true);
    });
    s.once("error", () => res(false));
  });
}

const readyScript = join(labRoot, "ready.mjs");
const silentScript = join(labRoot, "silent.mjs");
const exitScript = join(labRoot, "exit-now.mjs");
const sleepScript = join(labRoot, "sleep.mjs");

beforeAll(async () => {
  await mkdir(labRoot, { recursive: true });
  await writeFile(
    readyScript,
    [
      "console.log('starting up');",
      "console.log(JSON.stringify({ ready: true, envKeys: Object.keys(process.env), argv: process.argv.slice(2) }));",
      "console.error('postgres://encore:hunter2secret@127.0.0.1:5432/x');",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"),
  );
  await writeFile(silentScript, "setInterval(() => {}, 1000);\n");
  await writeFile(exitScript, "console.log('bye');\nprocess.exit(3);\n");
  await writeFile(sleepScript, "setInterval(() => {}, 1000);\n");
});

afterAll(async () => {
  for (const p of managed) {
    if (p.isRunning()) await stopManaged(p, { graceMs: 500 }).catch(() => undefined);
  }
  for (const pid of strays) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  if (redisHandle) await stopRedis(redisHandle).catch(() => undefined);
  if (pgHandle) await stopPostgres(pgHandle).catch(() => undefined);

  const { stdout } = await execFileAsync("ps", ["-axo", "pid=,args="]);
  const left = stdout.split("\n").filter((l) => l.includes(labPrefix));
  await rm(labRoot, { recursive: true, force: true });
  expect(left).toEqual([]);
});

describe("helpers", () => {
  it("databaseName is lab_-prefixed, lowercase, bounded and unique when truncated", () => {
    const a = databaseName(["Run-1", "Case A"]);
    expect(a).toMatch(/^lab_[a-z0-9_]+$/);
    expect(a.length).toBeLessThanOrEqual(63);
    const long1 = databaseName(["x".repeat(100), "one"]);
    const long2 = databaseName(["x".repeat(100), "two"]);
    expect(long1.length).toBeLessThanOrEqual(63);
    expect(long1).not.toBe(long2);
    expect(databaseName(["a-b"])).not.toBe(databaseName(["a_b"]));
  });

  it("freePort returns a bindable loopback port", async () => {
    const port = await freePort();
    expect(port).toBeGreaterThan(1023);
    expect(await portOpen(port)).toBe(false);
  });

  it("waitFor polls until a value arrives and times out with a clear message", async () => {
    let n = 0;
    expect(await waitFor(async () => (++n >= 3 ? n : null), { timeoutMs: 2000, intervalMs: 5, what: "counter" })).toBe(3);
    await expect(waitFor(async () => null, { timeoutMs: 50, intervalMs: 5, what: "nothing" })).rejects.toThrow(
      "timed out waiting for nothing",
    );
  });
});

describe("postgres (private cluster)", () => {
  it("starts a fresh cluster, is idempotent, manages databases and stops", async () => {
    const pgBin = await findPgBin(ownEnv);
    expect(pgBin, "Postgres binaries must be on PATH or in ENCORE_PG_BIN").not.toBeNull();

    const h = await startPostgres({ labRoot, port: pgPort, env: ownEnv, ...(pgBin ? { pgBin } : {}) });
    pgHandle = h;
    expect(h).toMatchObject({ kind: "postgres", owned: true, port: pgPort, dataDir: join(labRoot, "pg") });
    expect(h.url).toBe(`postgres://encore@127.0.0.1:${pgPort}/postgres`);
    expect(h.version).toMatch(/^17/);
    expect(h.pid).toBeGreaterThan(1);
    expect(await portOpen(pgPort)).toBe(true);

    const conf = await readFile(join(labRoot, "pg", "postgresql.conf"), "utf8");
    expect(conf).toContain("unix_socket_directories = ''");

    const again = await startPostgres({ labRoot, port: pgPort, env: ownEnv, ...(pgBin ? { pgBin } : {}) });
    expect(again.pid).toBe(h.pid);
    expect(again.owned).toBe(true);

    const name = databaseName(["svc", suffix, "case one"]);
    const url = await createDatabase(h.url, name);
    expect(url).toBe(`postgres://encore@127.0.0.1:${pgPort}/${name}`);
    expect(await listDatabases(h.url, "lab_")).toContain(name);
    expect(await listDatabases(h.url, "lab_zzz_nothing")).toEqual([]);
    await expect(createDatabase(h.url, 'bad"name')).rejects.toThrow("invalid database name");
    await dropDatabase(h.url, name);
    expect(await listDatabases(h.url, "lab_")).not.toContain(name);

    expect(await stopPostgres(h)).toBe(true);
    expect(await portOpen(pgPort)).toBe(false);
    pgHandle = null;
  });

  it("returns an unowned handle for ENCORE_CI_PG_URL and never stops it", async () => {
    const h = await startPostgres({
      labRoot,
      port: pgPort,
      env: { ENCORE_CI_PG_URL: "postgres://ci@127.0.0.1:1/postgres" },
    });
    expect(h).toMatchObject({ owned: false, dataDir: null, pid: null, url: "postgres://ci@127.0.0.1:1/postgres", port: 1 });
    expect(await stopPostgres(h)).toBe(false);
  });
});

describe("redis", () => {
  it("starts, is idempotent, answers PING and stops", async () => {
    const redisBin = await findRedisBinary({ env: ownEnv, cwd: repoRoot, build: false });
    expect(redisBin, "Redis 8.12.2 binary must be at ENCORE_REDIS_BIN or the cache").not.toBeNull();

    const h = await startRedis({ labRoot, port: redisPort, env: ownEnv, ...(redisBin ? { redisBin } : {}) });
    redisHandle = h;
    expect(h).toMatchObject({ kind: "redis", owned: true, port: redisPort, url: `redis://127.0.0.1:${redisPort}` });
    expect(h.version.startsWith("8.")).toBe(true);
    expect(h.pid).toBeGreaterThan(1);

    const r = new Redis(h.url, { maxRetriesPerRequest: 1, retryStrategy: () => null });
    r.on("error", () => undefined);
    try {
      expect(await r.ping()).toBe("PONG");
    } finally {
      r.disconnect();
    }

    const owner = JSON.parse(await readFile(join(labRoot, "redis", "owner.json"), "utf8")) as { pid: number; port: number };
    expect(owner).toMatchObject({ pid: h.pid, port: redisPort });

    const again = await startRedis({ labRoot, port: redisPort, env: ownEnv, ...(redisBin ? { redisBin } : {}) });
    expect(again.pid).toBe(h.pid);

    const pid = h.pid as number;
    expect(await stopRedis(h)).toBe(true);
    expect(pidAlive(pid)).toBe(false);
    expect(await portOpen(redisPort)).toBe(false);
    redisHandle = null;
  });

  it("returns an unowned handle for ENCORE_CI_REDIS_URL and never stops it", async () => {
    const h = await startRedis({ labRoot, port: redisPort, env: { ENCORE_CI_REDIS_URL: "redis://127.0.0.1:1" } });
    expect(h).toMatchObject({ owned: false, pid: null, dataDir: null, port: 1 });
    expect(await stopRedis(h)).toBe(false);
  });
});

describe("managed processes", () => {
  it("becomes ready, hides the parent env, logs redacted lines, and is killed only after identity checks", async () => {
    process.env.ENCORE_TEST_SECRET_PROBE = "xyz";
    const registryDir = join(labRoot, "registry");
    let p: ManagedProcess;
    try {
      p = track(
        spawnManaged({
          name: "ready-child",
          script: readyScript,
          cwd: labRoot,
          env: { ENCORE_EXPLICIT: "yes" },
          labels: labels("ready"),
          logPath: join(labRoot, "logs", "ready.log"),
          registryDir,
        }),
      );
    } finally {
      delete process.env.ENCORE_TEST_SECRET_PROBE;
    }

    const line = await p.ready;
    const envKeys = line.envKeys as string[];
    expect(envKeys).not.toContain("ENCORE_TEST_SECRET_PROBE");
    expect(envKeys).toEqual(expect.arrayContaining(["ENCORE_RUN_ID", "ENCORE_CASE_ID", "ENCORE_LAB_ID", "ENCORE_ROLE", "ENCORE_EXPLICIT"]));
    // macOS adds __CF_USER_TEXT_ENCODING to every child itself; it is not forwarded by us.
    for (const k of envKeys.filter((key) => key !== "__CF_USER_TEXT_ENCODING")) {
      expect([
        "PATH",
        "HOME",
        "TMPDIR",
        "LANG",
        "ENCORE_EXPLICIT",
        "ENCORE_RUN_ID",
        "ENCORE_CASE_ID",
        "ENCORE_LAB_ID",
        "ENCORE_ROLE",
      ]).toContain(k);
    }
    expect(line.argv).toEqual([`--encore-lab=${p.labels.labId}`, "--encore-role=worker", `--encore-run=${p.labels.runId}`]);

    expect(await verifyIdentity(p)).toMatchObject({ ok: true });
    expect(JSON.parse(await readFile(join(registryDir, `${p.pid}.json`), "utf8"))).toMatchObject({ pid: p.pid, labels: p.labels });

    const killed = await killVerified(p);
    expect(killed.exitObserved).toBe(true);
    expect(pidAlive(p.pid)).toBe(false);
    expect(p.isRunning()).toBe(false);
    await p.exited;
    await waitFor(
      async () =>
        (await readFile(join(registryDir, `${p.pid}.json`)).then(
          () => false,
          () => true,
        ))
          ? true
          : null,
      {
        timeoutMs: 3000,
        intervalMs: 20,
        what: "registry file removal",
      },
    );

    const log = await waitFor(
      async () => {
        const t = await readFile(p.logPath, "utf8");
        return t.includes("[redacted]") ? t : null;
      },
      { timeoutMs: 3000, intervalMs: 20, what: "log flush" },
    );
    expect(log).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z stdout starting up$/m);
    expect(log).toContain("stderr postgres://[redacted]@127.0.0.1:5432/x");
    expect(log).not.toContain("hunter2secret");
  });

  it("refuses to verify or kill a process that has exited", async () => {
    const p = track(
      spawnManaged({
        name: "exits",
        script: exitScript,
        cwd: labRoot,
        env: {},
        labels: labels("exits"),
        logPath: join(labRoot, "logs", "exits.log"),
      }),
    );
    await expect(p.ready).rejects.toThrow("exited before it was ready");
    const res = await p.exited;
    expect(res.code).toBe(3);
    expect(await verifyIdentity(p)).toMatchObject({ ok: false });
    const k = await killVerified(p);
    expect(k.exitObserved).toBe(false);
    expect(k.detail).toContain("refused");
  });

  it("rejects on ready timeout and kills the child", async () => {
    const p = track(
      spawnManaged({
        name: "silent",
        script: silentScript,
        cwd: labRoot,
        env: {},
        labels: labels("silent"),
        logPath: join(labRoot, "logs", "silent.log"),
        readyTimeoutMs: 400,
      }),
    );
    await expect(p.ready).rejects.toThrow("not ready within 400 ms");
    await p.exited;
    expect(pidAlive(p.pid)).toBe(false);
    expect(p.isRunning()).toBe(false);
  });

  it("stopManaged ends a running child with SIGTERM", async () => {
    const p = track(
      spawnManaged({
        name: "term",
        script: readyScript,
        cwd: labRoot,
        env: {},
        labels: labels("term", "api"),
        logPath: join(labRoot, "logs", "term.log"),
      }),
    );
    await p.ready;
    await stopManaged(p);
    expect(p.isRunning()).toBe(false);
    expect(pidAlive(p.pid)).toBe(false);
  });

  it("reapRegistered kills a registered leftover and ignores a file whose command line does not match", async () => {
    const registryDir = join(labRoot, "reap-registry");
    await mkdir(registryDir, { recursive: true });
    const leftoverLabels = labels("leftover", "provider");
    const otherLabels = labels("impostor", "provider");

    // A leftover as a crashed parent would have left it: our labels on the command line, a registry file on disk.
    const leftover = spawn(
      process.execPath,
      [sleepScript, `--encore-lab=${leftoverLabels.labId}`, `--encore-role=${leftoverLabels.role}`, `--encore-run=${leftoverLabels.runId}`],
      { stdio: "ignore", detached: true },
    );
    leftover.unref();
    const leftoverPid = leftover.pid as number;
    strays.push(leftoverPid);

    // A process that is not ours: its command line carries a different lab id than the registry claims.
    const foreign = spawn(process.execPath, [sleepScript, "--encore-lab=somebody-else"], { stdio: "ignore", detached: true });
    foreign.unref();
    const foreignPid = foreign.pid as number;
    strays.push(foreignPid);

    // Right after fork the command line is still the parent's; wait until exec shows the labels.
    for (const [pid, label] of [
      [leftoverPid, leftoverLabels.labId],
      [foreignPid, "somebody-else"],
    ] as const) {
      await waitFor(
        async () => {
          const { stdout } = await execFileAsync("ps", ["-o", "args=", "-p", String(pid)]);
          return stdout.includes(`--encore-lab=${label}`) ? true : null;
        },
        { timeoutMs: 5000, intervalMs: 20, what: `exec of pid ${pid}` },
      );
    }

    await writeFile(
      join(registryDir, `${leftoverPid}.json`),
      JSON.stringify({ pid: leftoverPid, labels: leftoverLabels, script: sleepScript }),
    );
    await writeFile(join(registryDir, `${foreignPid}.json`), JSON.stringify({ pid: foreignPid, labels: otherLabels, script: sleepScript }));
    // A different run must be left alone when filtering by runId.
    const otherRunLabels = { ...labels("otherrun", "worker"), runId: `${labPrefix}-other-run` };
    await writeFile(join(registryDir, "999999.json"), JSON.stringify({ pid: 999999, labels: otherRunLabels, script: sleepScript }));

    const reaped = await reapRegistered(registryDir, { runId: leftoverLabels.runId });
    expect(reaped).toHaveLength(1);
    expect(reaped[0]).toContain(`pid ${leftoverPid}`);
    expect(pidAlive(leftoverPid)).toBe(false);
    expect(pidAlive(foreignPid)).toBe(true);
    await expect(readFile(join(registryDir, `${leftoverPid}.json`))).rejects.toThrow();
    await expect(readFile(join(registryDir, `${foreignPid}.json`))).rejects.toThrow(); // stale entry removed
    await expect(readFile(join(registryDir, "999999.json"))).resolves.toBeTruthy(); // other run untouched

    process.kill(foreignPid, "SIGKILL");
    expect(await reapRegistered(join(labRoot, "no-such-registry"), {})).toEqual([]);
  });
});
