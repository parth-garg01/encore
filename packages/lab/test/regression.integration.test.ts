import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findRedisBinary } from "../src/bootstrap.ts";
import { runRegressionTest } from "../src/regression.ts";
import { runCheckoutScenario } from "../src/scenario.ts";
import { freePort, startPostgres, startRedis, stopPostgres, stopRedis } from "../src/services.ts";
import type { ServiceHandle } from "../src/services.ts";
import { ORDER_D, TARGET_DIR } from "./helpers/lab-fixture.ts";

let labRoot: string;
let pg: ServiceHandle | null = null;
let redis: ServiceHandle | null = null;
const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  labRoot = await mkdtemp(join(tmpdir(), "enc-"));
  const pgEnv = { ...process.env, ENCORE_CI_PG_URL: "" };
  const redisEnv = { ...process.env, ENCORE_CI_REDIS_URL: "" };
  const redisBin = await findRedisBinary({ env: redisEnv });
  if (!redisBin) throw new Error("no Redis binary found; set ENCORE_REDIS_BIN");
  pg = await startPostgres({ labRoot, port: await freePort(), env: pgEnv });
  redis = await startRedis({ labRoot, port: await freePort(), env: redisEnv, redisBin });
  for (const k of ["ENCORE_TEST_PG_URL", "ENCORE_TEST_REDIS_URL"]) saved[k] = process.env[k];
  process.env.ENCORE_TEST_PG_URL = pg.url;
  process.env.ENCORE_TEST_REDIS_URL = redis.url;
});

afterAll(async () => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  if (redis) await stopRedis(redis).catch(() => false);
  if (pg) await stopPostgres(pg).catch(() => false);
  await rm(labRoot, { recursive: true, force: true });
});

describe("regression harness against the real checkout target", () => {
  it("the H2 pattern example fails by assertion on the uncorrected baseline", async () => {
    const r = await runRegressionTest(TARGET_DIR, "test/examples/h2-duplicate-charge.test.ts", {
      env: { ENCORE_TEST_PG_URL: pg!.url, ENCORE_TEST_REDIS_URL: redis!.url },
    });
    expect(r.passed).toBe(false);
    expect(r.failureKind).toBe("assertion");
    expect(r.output).toMatch(/order A/);
  });

  it("a hook that is never reached is inconclusive, not a business failure", async () => {
    await expect(runCheckoutScenario({ sourceDir: TARGET_DIR, hook: "H3", orders: [ORDER_D] })).rejects.toThrow(/scenario inconclusive/);
  });
});
