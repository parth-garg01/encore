import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { CaseRecord, nowIso, parseManifest } from "@encore/contracts";
import type { DeliveryPattern, Hook, Observation, OrderInput } from "@encore/contracts";
import { findRedisBinary } from "./bootstrap.ts";
import { executeCase } from "./case-runner.ts";
import type { CaseServices } from "./case-runner.ts";
import { freePort, startPostgres, startRedis, stopPostgres, stopRedis } from "./services.ts";
import type { ServiceHandle } from "./services.ts";

const execFileAsync = promisify(execFile);

export interface ScenarioOptions {
  /** Target root: the directory holding encore.manifest.json. */
  sourceDir: string;
  /** Default null. */
  hook?: Hook | null;
  /** Default 1 (0 when `hook` is null). */
  interruptions?: number;
  /** Default "single". */
  deliveryPattern?: DeliveryPattern;
  /** Default: orders "A" and "B", two genuine equal-value orders from cust_001. */
  orders?: OrderInput[];
  /** Default `manifest.limits.caseTimeoutMs`. */
  timeoutMs?: number;
  /** Default 42. */
  seed?: number;
}

export interface ScenarioResult {
  perOrder: Record<string, { charges: number; successfulCharges: number; orders: number; receipts: number; attempts: number }>;
  hookReached: boolean | null;
  verdict: Observation["verdict"];
  verdictReason: string;
  observation: Observation;
  artifactDir: string;
}

const DEFAULT_ORDER_A: OrderInput = {
  orderId: "A",
  customerId: "cust_001",
  amountPaise: 50000,
  currency: "INR",
  paymentToken: "tok_ok",
  recipient: "cust_001@example.test",
};
const DEFAULT_ORDER_B: OrderInput = { ...DEFAULT_ORDER_A, orderId: "B" };

async function sourceSha(sourceDir: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", sourceDir, "rev-parse", "HEAD"], { timeout: 10_000 });
    const sha = stdout.trim();
    if (/^[0-9a-f]{40}$/.test(sha)) return sha;
  } catch {
    // not a Git checkout: fall through
  }
  return "0".repeat(40);
}

interface Provisioned {
  services: CaseServices;
  cleanup: () => Promise<void>;
}

/** Shared services named by the environment, or a private pair in a short temp dir. */
async function provisionServices(sourceDir: string): Promise<Provisioned> {
  const pgUrl = process.env.ENCORE_TEST_PG_URL;
  const redisUrl = process.env.ENCORE_TEST_REDIS_URL;
  if (pgUrl && redisUrl) {
    return { services: { pgAdminUrl: pgUrl, redisUrl, versions: {} }, cleanup: async () => undefined };
  }

  const labRoot = await mkdtemp(join(tmpdir(), "enc-"));
  let pg: ServiceHandle | null = null;
  let redis: ServiceHandle | null = null;
  const cleanup = async (): Promise<void> => {
    if (redis) await stopRedis(redis).catch(() => false);
    if (pg) await stopPostgres(pg).catch(() => false);
    await rm(labRoot, { recursive: true, force: true });
  };
  try {
    const pgEnv: NodeJS.ProcessEnv = { ...process.env, ENCORE_CI_PG_URL: "" };
    const redisEnv: NodeJS.ProcessEnv = { ...process.env, ENCORE_CI_REDIS_URL: "" };
    const redisBin = (await findRedisBinary({ env: redisEnv, cwd: sourceDir })) ?? (await findRedisBinary({ env: redisEnv }));
    if (!redisBin) throw new Error("no Redis binary found; set ENCORE_REDIS_BIN or ENCORE_TEST_REDIS_URL");
    const pgPort = await freePort();
    pg = await startPostgres({ labRoot, port: pgPort, env: pgEnv });
    const redisPort = await freePort();
    redis = await startRedis({ labRoot, port: redisPort, env: redisEnv, redisBin });
    return {
      services: { pgAdminUrl: pg.url, redisUrl: redis.url, versions: { postgres: pg.version, redis: redis.version } },
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

/**
 * Runs one checkout case against the target in `sourceDir` and reports per-order effect counts.
 * A "blocked" or "inconclusive" verdict throws: an unreached hook or a broken environment must never look
 * like a business assertion failure, or like a pass.
 */
export async function runCheckoutScenario(o: ScenarioOptions): Promise<ScenarioResult> {
  const sourceDir = resolve(o.sourceDir);
  const manifest = parseManifest(JSON.parse(await readFile(join(sourceDir, "encore.manifest.json"), "utf8")));
  const hook = o.hook ?? null;
  const id = randomBytes(4).toString("hex");
  const runId = `run_scenario_${id}`;
  const caseId = `case_scenario_${id}`;

  const record = CaseRecord.parse({
    schemaVersion: "encore/1",
    runId,
    at: nowIso(),
    correlationId: caseId,
    caseId,
    target: manifest.name,
    workflow: "checkout",
    phase: "planned",
    revision: "baseline",
    seed: o.seed ?? 42,
    hook,
    interruptions: o.interruptions ?? (hook === null ? 0 : 1),
    deliveryPattern: o.deliveryPattern ?? "single",
    providerDelayMs: 0,
    inputs: o.orders ?? [DEFAULT_ORDER_A, DEFAULT_ORDER_B],
    expectedInvariants: manifest.invariants,
    sourceSha: await sourceSha(sourceDir),
    reason: `scenario ${hook ?? "control"}`,
    attempt: 1,
  });

  const artifactRoot = process.env.ENCORE_SCENARIO_ARTIFACTS;
  let artifactDir: string;
  if (artifactRoot) {
    artifactDir = join(resolve(artifactRoot), caseId);
    await mkdir(artifactDir, { recursive: true });
  } else {
    artifactDir = await mkdtemp(join(tmpdir(), "enc-art-"));
  }

  const { services, cleanup } = await provisionServices(sourceDir);
  let observation: Observation;
  try {
    observation = await executeCase({
      runId,
      caseRecord: record,
      // A duplicate pattern is an injected fault too, and a control run would drop it.
      kind: hook === null && record.deliveryPattern === "single" ? "control" : "exercise",
      sourceDir,
      artifactDir,
      services,
      manifest,
      ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
    });
  } finally {
    await cleanup();
  }

  if (observation.verdict === "blocked" || observation.verdict === "inconclusive") {
    throw new Error(`scenario ${observation.verdict}: ${observation.verdictReason} (artifacts: ${artifactDir})`);
  }

  const perOrder: ScenarioResult["perOrder"] = {};
  for (const c of observation.counts) {
    perOrder[c.orderId] = {
      charges: c.charges,
      successfulCharges: c.successfulCharges,
      orders: c.orders,
      receipts: c.receipts,
      attempts: c.attempts,
    };
  }
  return {
    perOrder,
    hookReached: observation.hookReached,
    verdict: observation.verdict,
    verdictReason: observation.verdictReason,
    observation,
    artifactDir,
  };
}
