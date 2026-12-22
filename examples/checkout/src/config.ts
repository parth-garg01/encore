// BullMQ bounds. Together they set how long a killed worker's job takes to recover.

/** Total tries per job (first run plus retries after thrown errors). */
export const JOB_ATTEMPTS = 3;
/** Fixed 300 ms pause between retries after a thrown error. */
export const JOB_BACKOFF = { type: "fixed", delay: 300 } as const;
/**
 * A running job's lock lasts this long unless renewed. A SIGKILLed worker cannot renew it,
 * so the lock expires after LOCK_DURATION_MS.
 */
export const LOCK_DURATION_MS = 2000;
/** How often a worker looks for jobs whose lock expired and moves them back to wait. */
export const STALLED_INTERVAL_MS = 1000;
/**
 * A job found stalled more than this many times is failed instead of redelivered,
 * so repeated interruptions are bounded.
 */
export const MAX_STALLED_COUNT = 2;

export interface Config {
  databaseUrl: string;
  redisUrl: string;
  queuePrefix: string;
  queueName: string;
  providerUrl: string;
  receiptUrl: string;
  workerConcurrency: number;
  apiPort: number;
  barrierUrl: string | undefined;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name];
  if (v === undefined || v === "") throw new Error(`Missing required environment variable ${name}`);
  return v;
}

function intVar(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const v = env[name];
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new Error(`Environment variable ${name} must be a non-negative integer`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const providerUrl = required(env, "PROVIDER_URL");
  return {
    databaseUrl: required(env, "DATABASE_URL"),
    redisUrl: required(env, "REDIS_URL"),
    queuePrefix: env.QUEUE_PREFIX || "checkout",
    queueName: env.QUEUE_NAME || "checkout",
    providerUrl,
    receiptUrl: env.RECEIPT_URL || providerUrl,
    workerConcurrency: intVar(env, "WORKER_CONCURRENCY", 1) || 1,
    apiPort: intVar(env, "API_PORT", 0),
    barrierUrl: env.ENCORE_BARRIER_URL || undefined,
  };
}

let cached: Config | undefined;
/** Read the environment once. */
export function config(): Config {
  cached ??= loadConfig();
  return cached;
}
