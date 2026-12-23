import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkPrerequisites } from "@encore/lab";
import { collectCapabilities } from "../src/doctor.ts";
import { repoRoot } from "../src/paths.ts";

let dir = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "encore-doctor-"));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function script(name: string, output: string): string {
  const path = join(dir, name);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `#!/bin/sh\necho "${output}"\n`);
  chmodSync(path, 0o755);
  return path;
}

async function capability(name: string, env: NodeJS.ProcessEnv) {
  const all = await collectCapabilities({ PATH: process.env.PATH, ENCORE_MODEL: "policy", ...env });
  return all.find((c) => c.name === name);
}

describe("doctor (D-026)", () => {
  it("agrees with the lab about Redis and Postgres on this machine", async () => {
    const env = { PATH: process.env.PATH };
    for (const p of await checkPrerequisites({ env, cwd: repoRoot() }))
      expect((await capability(p.name, env))?.status, p.name).toBe(p.ok ? "ready" : "unavailable");
  });

  it("accepts the pinned Redis from ENCORE_REDIS_BIN and refuses another version, without printing the path", async () => {
    const good = script("redis-good", "Redis server v=8.12.2 sha=00000000:0 malloc=libc");
    expect(await capability("redis", { ENCORE_REDIS_BIN: good })).toMatchObject({
      status: "ready",
      detail: "Redis server v=8.12.2 found via ENCORE_REDIS_BIN",
    });
    const old = await capability("redis", { ENCORE_REDIS_BIN: script("redis-old", "Redis server v=7.4.0 sha=0") });
    expect(old).toMatchObject({ status: "unavailable", detail: "wrong version via ENCORE_REDIS_BIN" });
    expect(JSON.stringify(old)).not.toContain(dir);
  });

  it("refuses a Postgres that is not version 17", async () => {
    for (const tool of ["initdb", "pg_ctl"]) script(`pg18/${tool}`, "");
    script("pg18/postgres", "postgres (PostgreSQL) 18.7");
    expect(await capability("postgres", { ENCORE_PG_BIN: join(dir, "pg18") })).toMatchObject({ status: "unavailable" });
  });

  it("finds Tirion through a path that starts with ~, as the repair worker does", async () => {
    const inHome = mkdtempSync(join(homedir(), ".encore-doctor-test-"));
    try {
      const bin = join(inHome, "tirion");
      writeFileSync(bin, "#!/bin/sh\n", { mode: 0o755 });
      expect((await capability("tirion", { ENCORE_TIRION_BIN: bin.replace(homedir(), "~") }))?.status).toBe("ready");
    } finally {
      rmSync(inHome, { recursive: true, force: true });
    }
  });

  it("advises settings that exist: no --model flag, and publishing is off by default", async () => {
    const api = await capability("model", { ENCORE_MODEL: "anthropic:claude-sonnet-5-5" });
    expect(api?.fix).toContain("ENCORE_MODEL=policy");
    // Without a claude binary this one has a fix text too; on a machine that has it, the fix is null.
    const claude = await capability("model", { ENCORE_MODEL: "claude-code:claude-sonnet-5-5" });
    expect(`${api?.fix} ${claude?.fix}`).not.toContain("--model");
    const c = await capability("publish", {});
    expect(c?.status).toBe("degraded");
    expect(c?.fix).not.toContain("ENCORE_PUBLISH");
  });

  it("says what publishing needs, and that the gate of a pull request needs no token", async () => {
    const on = { ENCORE_PUBLISH: "true" };
    const set = { ...on, ENCORE_GITHUB_REPO: "acme/shop", SONAR_ORGANIZATION: "o", SONAR_PROJECT_KEY: "k" };
    expect((await capability("publish", on))?.detail).toContain("ENCORE_GITHUB_REPO, SONAR_ORGANIZATION, SONAR_PROJECT_KEY");
    expect((await capability("publish", { ...set, PATH: "" }))?.fix).toContain("GitHub CLI");
    script("bin/gh", "");
    expect((await capability("publish", { ...set, PATH: join(dir, "bin") }))?.status).toBe("ready");
    expect((await capability("sonar", set))?.status).toBe("ready");
    expect((await capability("sonar", { ...set, ENCORE_PUBLISH: "false" }))?.detail).toBe("not set: SONAR_TOKEN");
  });
});
