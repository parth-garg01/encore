// `doctor`: what this build and machine can do. Environment variables are reported as set / not set, never by value.
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { checkModelCapability } from "@encore/agents";
import { plainText } from "@encore/contracts";
import type { Capability } from "@encore/contracts";
import { EXIT, print, printJson } from "./cli-args.ts";
import type { Flags } from "./cli-args.ts";
import { isUnavailable, loadLab, loadRepair, loadReport } from "./deps.ts";
import { repoRoot } from "./paths.ts";
import { DEFAULT_MODEL } from "./wiring.ts";

export const ENV_NAMES = [
  "ENCORE_MODEL",
  "ENCORE_MODEL_CALL_BUDGET",
  "ENCORE_MODEL_CALL_TIMEOUT_S",
  "ENCORE_TIRION_BIN",
  "SONAR_HOST_URL",
  "SONAR_ORGANIZATION",
  "SONAR_PROJECT_KEY",
  "SONAR_TOKEN",
  "ENCORE_PORT_BASE",
  "ENCORE_PG_BIN",
  "ENCORE_REDIS_BIN",
  "ENCORE_PUBLISH",
  "ENCORE_RUNS_DIR",
  "ENCORE_MAX_WAITING_CASES",
  "ENCORE_MAX_ACTIVE_LABS",
  "ENCORE_DASHBOARD_PORT",
] as const;

const API_KEY_NAMES = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY"] as const;

const ready = (name: string, detail: string): Capability => ({ name, status: "ready", detail, fix: null });
const missing = (name: string, detail: string, fix: string): Capability => ({ name, status: "unavailable", detail, fix });
const degraded = (name: string, detail: string, fix: string): Capability => ({ name, status: "degraded", detail, fix });

const isSet = (env: NodeJS.ProcessEnv, name: string): boolean => (env[name] ?? "").trim() !== "";

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function onPath(env: NodeJS.ProcessEnv, bin: string): string | null {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir && executable(join(dir, bin))) return join(dir, bin);
  }
  return null;
}

function nodeCapability(): Capability {
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  return major > 22 || (major === 22 && minor >= 18)
    ? ready("node", `Node ${process.versions.node}`)
    : missing("node", `Node ${process.versions.node} is too old`, "Install Node 22.18 or newer (see .nvmrc).");
}

function sqliteCapability(): Capability {
  try {
    const db = new DatabaseSync(":memory:");
    const row = db.prepare("SELECT sqlite_version() AS v").get() as { v: string };
    db.close();
    return ready("sqlite", `node:sqlite, SQLite ${row.v}`);
  } catch (err) {
    return missing("sqlite", `node:sqlite failed: ${err instanceof Error ? err.message : String(err)}`, "Use Node 22.18 or newer.");
  }
}

async function omegaCapability(): Promise<Capability> {
  try {
    const mod = await import("@future-agi/omega-core");
    if (typeof mod.createOmega !== "function") throw new Error("createOmega is not exported");
    return ready("omega", "@future-agi/omega-core loads");
  } catch (err) {
    return missing("omega", `@future-agi/omega-core failed: ${err instanceof Error ? err.message : String(err)}`, "Run npm install.");
  }
}

async function modelCapability(env: NodeJS.ProcessEnv): Promise<Capability> {
  try {
    return await checkModelCapability(env.ENCORE_MODEL?.trim() || DEFAULT_MODEL, env);
  } catch (err) {
    return missing("model", err instanceof Error ? err.message : String(err), "Fix ENCORE_MODEL.");
  }
}

async function packageCapability(name: string, load: () => Promise<object>): Promise<Capability> {
  const loaded = await load();
  return isUnavailable(loaded) ? loaded.unavailable : ready(name, `@encore/${name} loads`);
}

function postgresCapability(env: NodeJS.ProcessEnv): Capability {
  const bin = env.ENCORE_PG_BIN?.trim();
  const absent = ["initdb", "pg_ctl"].filter((name) => (bin ? !executable(join(bin, name)) : onPath(env, name) === null));
  return absent.length === 0
    ? ready("postgres", `initdb and pg_ctl found ${bin ? "in ENCORE_PG_BIN" : "on PATH"}`)
    : missing("postgres", `not found: ${absent.join(", ")}`, "Install PostgreSQL and set ENCORE_PG_BIN to its bin directory.");
}

function binaryCapability(env: NodeJS.ProcessEnv, name: string, bin: string, variable: string, fallback?: string): Capability {
  const configured = env[variable]?.trim();
  const found = configured ? executable(configured) : onPath(env, bin) !== null || (fallback !== undefined && executable(fallback));
  return found
    ? ready(name, `${bin} found${configured ? ` via ${variable}` : ""}`)
    : missing(name, `${bin} was not found`, `Install ${bin} or set ${variable}.`);
}

export async function collectCapabilities(env: NodeJS.ProcessEnv = process.env): Promise<Capability[]> {
  const keys = API_KEY_NAMES.map((name) => `${name} ${isSet(env, name) ? "set" : "not set"}`);
  const sonar = ["SONAR_TOKEN", "SONAR_ORGANIZATION", "SONAR_PROJECT_KEY"].filter((name) => !isSet(env, name));
  const webDist = join(repoRoot(), "apps", "web", "dist");
  return [
    nodeCapability(),
    sqliteCapability(),
    await omegaCapability(),
    await modelCapability(env),
    onPath(env, "claude")
      ? ready("claude", "claude binary found on PATH")
      : missing("claude", "claude binary was not found", "Install Claude Code, or choose another model with ENCORE_MODEL."),
    API_KEY_NAMES.some((name) => isSet(env, name))
      ? ready("api-keys", keys.join(", "))
      : degraded("api-keys", keys.join(", "), "Only needed for API models."),
    await packageCapability("lab", loadLab),
    await packageCapability("repair", loadRepair),
    await packageCapability("report", loadReport),
    postgresCapability(env),
    binaryCapability(env, "redis", "redis-server", "ENCORE_REDIS_BIN"),
    binaryCapability(env, "tirion", "tirion", "ENCORE_TIRION_BIN", join(homedir(), ".local", "bin", "tirion")),
    sonar.length === 0
      ? ready("sonar", "Sonar configuration is present")
      : missing("sonar", `not set: ${sonar.join(", ")}`, "Set the SONAR_* variables to enable the quality gate."),
    env.ENCORE_PUBLISH === "true"
      ? ready("publish", "publishing is enabled (ENCORE_PUBLISH=true)")
      : degraded("publish", "publishing is disabled", "Set ENCORE_PUBLISH=true to open draft pull requests."),
    existsSync(webDist)
      ? ready("web", "apps/web/dist is built")
      : missing("web", "apps/web/dist is not built; the dashboard serves the API only", "Run npm run build."),
  ].map((c) => ({ ...c, detail: plainText(c.detail, 500) }));
}

export async function doctorCommand(flags: Flags): Promise<number> {
  const env = process.env;
  const capabilities = await collectCapabilities(env);
  const environment = Object.fromEntries(ENV_NAMES.map((name) => [name, isSet(env, name) ? "set" : "not set"]));
  if (flags.has("json")) printJson({ capabilities, environment });
  else {
    for (const c of capabilities) print(`${c.status.padEnd(11)} ${c.name.padEnd(9)} ${c.detail}${c.fix ? ` Fix: ${c.fix}` : ""}`);
    print("");
    for (const [name, state] of Object.entries(environment)) print(`${name}: ${state}`);
  }
  const core = capabilities.filter((c) => c.name === "node" || c.name === "sqlite" || c.name === "omega");
  return core.every((c) => c.status === "ready") ? EXIT.ok : EXIT.capability;
}
