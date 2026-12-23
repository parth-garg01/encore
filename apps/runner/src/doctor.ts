// `doctor`: what this build and machine can do. Environment variables are reported as set / not set, never by value.
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { checkModelCapability } from "@encore/agents";
import { plainText } from "@encore/contracts";
import type { Capability } from "@encore/contracts";
import type { checkPrerequisites, Prereq } from "@encore/lab";
import { defaultTirionBin } from "@encore/repair";
import { EXIT, print, printJson } from "./cli-args.ts";
import type { Flags } from "./cli-args.ts";
import { isUnavailable, loadLab, loadRepair, loadReport, publishOn } from "./deps.ts";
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
  "ENCORE_GITHUB_REPO",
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
    const c = await checkModelCapability(env.ENCORE_MODEL?.trim() || DEFAULT_MODEL, env);
    // The agents package suggests a --model flag, but the CLI has none: the model comes from ENCORE_MODEL.
    return { ...c, fix: c.fix?.replace("--model policy", "ENCORE_MODEL=policy").replace("--model", "ENCORE_MODEL") ?? null };
  } catch (err) {
    return missing("model", err instanceof Error ? err.message : String(err), "Fix ENCORE_MODEL.");
  }
}

async function packageCapability(name: string, load: () => Promise<object>): Promise<Capability> {
  const loaded = await load();
  return isUnavailable(loaded) ? loaded.unavailable : ready(name, `@encore/${name} loads`);
}

/** The lab's own lookup, so that doctor, ops/bootstrap.ts and a run always agree. Never prints the variable's value. */
async function serviceCapabilities(env: NodeJS.ProcessEnv): Promise<Capability[]> {
  const variables = { postgres: "ENCORE_PG_BIN", redis: "ENCORE_REDIS_BIN" } as const;
  let found: Prereq[];
  try {
    const lab: { checkPrerequisites?: typeof checkPrerequisites } = await import("@encore/lab");
    if (!lab.checkPrerequisites) throw new Error("the lab is not available in this build");
    found = await lab.checkPrerequisites({ env, cwd: repoRoot() });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return Object.keys(variables).map((name) => missing(name, `cannot check: ${reason}`, "Run npm install."));
  }
  return found.map((p) => {
    const variable = variables[p.name];
    const configured = env[variable];
    const used = p.path !== null && p.path === configured;
    const place = used ? `via ${variable}` : p.name === "redis" ? "in .encore/cache" : "on PATH";
    const ignored = configured && !used ? `; ${variable} is set but is not usable` : "";
    if (p.ok) return ready(p.name, `${p.version?.split(" sha=")[0] ?? p.name} found ${place}${ignored}`);
    const problem = p.path === null ? "not found" : p.version === null ? `found ${place}, but it does not run` : `wrong version ${place}`;
    return missing(p.name, `${problem}${ignored}`, p.fix ?? `Set ${variable}.`);
  });
}

function tirionCapability(env: NodeJS.ProcessEnv): Capability {
  // The same path rule as the repair worker, which also expands `~`.
  return executable(defaultTirionBin(env))
    ? ready("tirion", `tirion found${isSet(env, "ENCORE_TIRION_BIN") ? " via ENCORE_TIRION_BIN" : ""}`)
    : missing("tirion", "tirion was not found", "Install Tirion in ~/.local/bin or set ENCORE_TIRION_BIN.");
}

function publishCapability(env: NodeJS.ProcessEnv): Capability {
  if (!publishOn(env))
    return degraded(
      "publish",
      "real runs do not push or open pull requests: publishing is off",
      "Review the candidate branch in the report, then open the pull request by hand.",
    );
  const needs = ["ENCORE_GITHUB_REPO", "SONAR_ORGANIZATION", "SONAR_PROJECT_KEY"].filter((name) => !isSet(env, name));
  if (needs.length > 0) return missing("publish", `publishing is on, but not set: ${needs.join(", ")}`, "Set these variables.");
  return onPath(env, "gh")
    ? ready("publish", "each repair that passes replay is pushed and gets a draft pull request; the login of gh is not checked here")
    : missing("publish", "publishing is on, but gh was not found", "Install the GitHub CLI and run gh auth login.");
}

export async function collectCapabilities(env: NodeJS.ProcessEnv = process.env): Promise<Capability[]> {
  const keys = API_KEY_NAMES.map((name) => `${name} ${isSet(env, name) ? "set" : "not set"}`);
  // The gate of a pull request in a public project can be read without a token.
  const names = publishOn(env) ? ["SONAR_ORGANIZATION", "SONAR_PROJECT_KEY"] : ["SONAR_TOKEN", "SONAR_ORGANIZATION", "SONAR_PROJECT_KEY"];
  const sonar = names.filter((name) => !isSet(env, name));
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
    ...(await serviceCapabilities(env)),
    tirionCapability(env),
    sonar.length === 0
      ? ready("sonar", "Sonar configuration is present")
      : missing("sonar", `not set: ${sonar.join(", ")}`, "Set the SONAR_* variables to enable the quality gate."),
    publishCapability(env),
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
