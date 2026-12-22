import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { checkPrerequisites, findPgBin, findRedisBinary, withStdoutRedirectedToStderr } from "../src/bootstrap.ts";

// Stands in for the slow source build. Like the library, it writes <downloadDir>/<version>/redis-server.
vi.mock("redis-memory-server/lib/util/RedisBinary.js", () => ({
  default: {
    getPath: async ({ version, downloadDir }: { version: string; downloadDir: string }) => {
      const bin = join(downloadDir, version, "redis-server");
      await mkdir(join(downloadDir, version));
      await executable(bin);
      return bin;
    },
  },
}));

let tmp: string;

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "encore-bootstrap-"));
});

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

async function executable(path: string): Promise<void> {
  await writeFile(path, "#!/bin/sh\nexit 0\n");
  await chmod(path, 0o755);
}

describe("findRedisBinary", () => {
  it("honours ENCORE_REDIS_BIN", async () => {
    const bin = join(tmp, "my-redis-server");
    await executable(bin);
    expect(await findRedisBinary({ env: { ENCORE_REDIS_BIN: bin }, cwd: tmp, build: false })).toBe(bin);
  });

  it("ignores ENCORE_REDIS_BIN when it is not an executable file", async () => {
    const missing = join(tmp, "does-not-exist");
    expect(await findRedisBinary({ env: { ENCORE_REDIS_BIN: missing }, cwd: tmp, build: false })).toBeNull();
    const notExec = join(tmp, "plain.txt");
    await writeFile(notExec, "x");
    await chmod(notExec, 0o644);
    expect(await findRedisBinary({ env: { ENCORE_REDIS_BIN: notExec }, cwd: tmp, build: false })).toBeNull();
  });

  it("finds the pinned binary in the cache under cwd", async () => {
    const root = join(tmp, "repo");
    const dir = join(root, ".encore", "cache", "redis-binaries", "8.12.2");
    await mkdir(dir, { recursive: true });
    const bin = join(dir, "redis-server");
    await executable(bin);
    expect(await findRedisBinary({ env: {}, cwd: root, build: false })).toBe(bin);
  });

  it("builds into the cache where the next lookup without a build finds it (D-026)", async () => {
    vi.stubEnv("REDISMS_VERSION", "8.12.2");
    const root = join(tmp, "fresh");
    await mkdir(root);
    const built = await findRedisBinary({ env: {}, cwd: root, build: true });
    expect(built).toBe(join(root, ".encore", "cache", "redis-binaries", "8.12.2", "redis-server"));
    expect(await findRedisBinary({ env: {}, cwd: root })).toBe(built);
    vi.unstubAllEnvs();
  });

  it("returns null when nothing is found and build is false", async () => {
    const fake = join(tmp, "nowhere");
    await mkdir(fake, { recursive: true });
    expect(await findRedisBinary({ env: {}, cwd: fake, build: false })).toBeNull();
  });
});

describe("findPgBin", () => {
  it("honours ENCORE_PG_BIN", async () => {
    const dir = join(tmp, "pgbin");
    await mkdir(dir, { recursive: true });
    for (const tool of ["initdb", "pg_ctl", "postgres"]) await executable(join(dir, tool));
    expect(await findPgBin({ ENCORE_PG_BIN: dir, PATH: "" })).toBe(dir);
  });

  it("rejects a directory that lacks one of the tools, then falls back to PATH", async () => {
    const partial = join(tmp, "partial");
    await mkdir(partial, { recursive: true });
    await executable(join(partial, "initdb"));
    expect(await findPgBin({ ENCORE_PG_BIN: partial, PATH: "" })).toBeNull();

    const onPath = join(tmp, "onpath");
    await mkdir(onPath, { recursive: true });
    for (const tool of ["initdb", "pg_ctl", "postgres"]) await executable(join(onPath, tool));
    expect(await findPgBin({ ENCORE_PG_BIN: partial, PATH: `${join(tmp, "empty")}:${onPath}` })).toBe(onPath);
  });
});

describe("checkPrerequisites", () => {
  it.each([
    ["17.6 (Homebrew)", true],
    ["18.7", false],
    ["16.17", false],
  ])("PostgreSQL %s: ok is %s", async (version, ok) => {
    const dir = await mkdtemp(join(tmp, "pg-"));
    for (const tool of ["initdb", "pg_ctl"]) await executable(join(dir, tool));
    await writeFile(join(dir, "postgres"), `#!/bin/sh\necho "postgres (PostgreSQL) ${version}"\n`, { mode: 0o755 });
    const [pg] = await checkPrerequisites({ env: { ENCORE_PG_BIN: dir, PATH: "" }, cwd: dir });
    expect(pg).toMatchObject({ name: "postgres", ok });
    expect(pg?.fix === null).toBe(ok);
  });
});

describe("withStdoutRedirectedToStderr", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends stdout writes to stderr, returns the result and restores the original write", async () => {
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const original = process.stdout.write;

    const result = await withStdoutRedirectedToStderr(async () => {
      process.stdout.write("Downloading...");
      return 42;
    });

    expect(result).toBe(42);
    expect(stderr).toHaveBeenCalledWith("Downloading...");
    expect(stdout).not.toHaveBeenCalled();
    expect(process.stdout.write).toBe(original);
  });

  it("restores the original write when fn throws", async () => {
    const original = process.stdout.write;

    await expect(
      withStdoutRedirectedToStderr(async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(process.stdout.write).toBe(original);
  });
});
