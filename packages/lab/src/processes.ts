import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync, writeFileSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { compareCodeUnits, redact } from "@encore/contracts";

const execFileAsync = promisify(execFile);

export interface Labels {
  runId: string;
  caseId: string;
  labId: string;
  role: "worker" | "provider" | "api";
}

export interface ReadyLine {
  ready: true;
  pid?: number;
  port?: number;
  [k: string]: unknown;
}

export interface ManagedProcess {
  readonly name: string;
  readonly pid: number;
  readonly labels: Labels;
  readonly logPath: string;
  /** First stdout line that parses as JSON with `ready === true`. Rejects on exit before ready or on `readyTimeoutMs`. */
  readonly ready: Promise<ReadyLine>;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  isRunning(): boolean;
}

export interface SpawnManagedOptions {
  name: string;
  script: string;
  cwd: string;
  env: Record<string, string>;
  labels: Labels;
  logPath: string;
  readyTimeoutMs?: number;
  registryDir?: string;
}

/** The child object behind each handle. Identity checks and signals go through it, never through a bare pid. */
const children = new WeakMap<ManagedProcess, ChildProcess>();

const INHERITED_ENV = ["PATH", "HOME", "TMPDIR", "LANG"] as const;

/** Command line of a pid (`ps -o args=`), or null when no such process exists. */
export async function commandLine(pid: number): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "args=", "-p", String(pid)], { timeout: 10_000 });
    const line = stdout.trim();
    return line === "" ? null : line;
  } catch {
    return null;
  }
}

/** True while a process with this pid exists (EPERM still counts as existing). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function waitForPidGone(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!pidAlive(pid)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 25));
  }
}

function lineSplitter(onLine: (line: string) => void): { push: (chunk: string) => void; flush: () => void } {
  let buf = "";
  return {
    push(chunk) {
      buf += chunk;
      let i = buf.indexOf("\n");
      while (i >= 0) {
        onLine(buf.slice(0, i).replace(/\r$/, ""));
        buf = buf.slice(i + 1);
        i = buf.indexOf("\n");
      }
    },
    flush() {
      if (buf !== "") onLine(buf.replace(/\r$/, ""));
      buf = "";
    },
  };
}

function parseReady(line: string): ReadyLine | null {
  const t = line.trim();
  if (!t.startsWith("{")) return null;
  try {
    const v: unknown = JSON.parse(t);
    if (v !== null && typeof v === "object" && !Array.isArray(v) && (v as { ready?: unknown }).ready === true) return v as ReadyLine;
  } catch {
    // not JSON: ordinary log output
  }
  return null;
}

export function spawnManaged(o: SpawnManagedOptions): ManagedProcess {
  const { labels } = o;
  const env: Record<string, string> = {};
  for (const k of INHERITED_ENV) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  Object.assign(env, o.env, {
    ENCORE_RUN_ID: labels.runId,
    ENCORE_CASE_ID: labels.caseId,
    ENCORE_LAB_ID: labels.labId,
    ENCORE_ROLE: labels.role,
  });

  const args = [o.script, `--encore-lab=${labels.labId}`, `--encore-role=${labels.role}`, `--encore-run=${labels.runId}`];
  const child = spawn(process.execPath, args, { cwd: o.cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  child.on("error", () => {
    // Spawn failures are reported through `pid === undefined` below or through `exited`.
  });
  const pid = child.pid;
  if (pid === undefined) throw new Error(`failed to spawn ${o.name}: ${process.execPath} ${o.script}`);

  mkdirSync(dirname(o.logPath), { recursive: true });
  const log = createWriteStream(o.logPath, { flags: "a" });
  log.on("error", () => {
    // A broken log file must not take the harness down.
  });
  const writeLine = (stream: "stdout" | "stderr", line: string): void => {
    log.write(`${new Date().toISOString()} ${stream} ${redact(line)}\n`);
  };

  let registryFile: string | null = null;
  if (o.registryDir) {
    mkdirSync(o.registryDir, { recursive: true });
    registryFile = join(o.registryDir, `${pid}.json`);
    writeFileSync(registryFile, JSON.stringify({ pid, labels, script: o.script, startedAt: new Date().toISOString() }));
  }

  let settled = false;
  let resolveReady!: (v: ReadyLine) => void;
  let rejectReady!: (e: Error) => void;
  const ready = new Promise<ReadyLine>((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });
  ready.catch(() => {
    // The caller may never await `ready`; keep a rejection from becoming unhandled.
  });
  const settle = (fn: () => void): void => {
    if (settled) return;
    settled = true;
    fn();
  };

  const timeoutMs = o.readyTimeoutMs ?? 30_000;
  const timer = setTimeout(() => {
    settle(() => rejectReady(new Error(`${o.name} was not ready within ${timeoutMs} ms`)));
    child.kill("SIGKILL");
  }, timeoutMs);

  const out = lineSplitter((line) => {
    writeLine("stdout", line);
    const r = parseReady(line);
    if (r) settle(() => resolveReady(r));
  });
  const err = lineSplitter((line) => writeLine("stderr", line));
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (c: string) => out.push(c));
  child.stderr.on("data", (c: string) => err.push(c));

  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      if (registryFile) void rm(registryFile, { force: true });
      resolve({ code, signal });
    });
  });
  child.once("close", (code, signal) => {
    out.flush();
    err.flush();
    log.end();
    settle(() => rejectReady(new Error(`${o.name} exited before it was ready (code ${String(code)}, signal ${String(signal)})`)));
  });

  const handle: ManagedProcess = {
    name: o.name,
    pid,
    labels,
    logPath: o.logPath,
    ready,
    exited,
    isRunning: () => child.exitCode === null && child.signalCode === null,
  };
  children.set(handle, child);
  return handle;
}

/** Ours only if this module's own child object is still running and the live command line carries our labels. */
export async function verifyIdentity(p: ManagedProcess): Promise<{ ok: boolean; detail: string }> {
  const child = children.get(p);
  if (!child) return { ok: false, detail: "not a process spawned by this module" };
  if (child.exitCode !== null || child.signalCode !== null) {
    return { ok: false, detail: `pid ${p.pid} has already exited` };
  }
  const args = await commandLine(p.pid);
  if (args === null) return { ok: false, detail: `pid ${p.pid} has no command line` };
  const wantLab = `--encore-lab=${p.labels.labId}`;
  const wantRole = `--encore-role=${p.labels.role}`;
  if (!args.includes(wantLab) || !args.includes(wantRole)) {
    return { ok: false, detail: `pid ${p.pid} command line does not carry ${wantLab} ${wantRole}` };
  }
  return { ok: true, detail: `pid ${p.pid} carries ${wantLab} ${wantRole}` };
}

async function raceExit(p: ManagedProcess, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((res) => {
    timer = setTimeout(() => res(false), ms);
  });
  try {
    return await Promise.race([p.exited.then(() => true as const), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function killVerified(p: ManagedProcess, o: { timeoutMs?: number } = {}): Promise<{ exitObserved: boolean; detail: string }> {
  const id = await verifyIdentity(p);
  if (!id.ok) return { exitObserved: false, detail: `refused to kill: ${id.detail}` };
  const timeoutMs = o.timeoutMs ?? 5000;
  const child = children.get(p);
  child?.kill("SIGKILL");
  const exited = await raceExit(p, timeoutMs);
  const gone = exited && (await waitForPidGone(p.pid, timeoutMs));
  return {
    exitObserved: exited && gone,
    detail: exited && gone ? `pid ${p.pid} killed and gone` : `pid ${p.pid} exit observed=${exited}, pid gone=${gone}`,
  };
}

/** SIGTERM, then SIGKILL after `graceMs`; resolves once the child has exited. */
export async function stopManaged(p: ManagedProcess, o: { graceMs?: number } = {}): Promise<void> {
  const child = children.get(p);
  if (!child || !p.isRunning()) {
    await p.exited;
    return;
  }
  child.kill("SIGTERM");
  if (await raceExit(p, o.graceMs ?? 3000)) return;
  child.kill("SIGKILL");
  await raceExit(p, 5000);
}

interface RegistryEntry {
  pid: number;
  labels: Labels;
}

function parseEntry(text: string): RegistryEntry | null {
  try {
    const v = JSON.parse(text) as Partial<RegistryEntry> | null;
    if (!v || typeof v.pid !== "number" || !Number.isInteger(v.pid) || v.pid <= 1) return null;
    const l = v.labels;
    if (!l || typeof l.labId !== "string" || l.labId === "" || typeof l.runId !== "string") return null;
    return { pid: v.pid, labels: l };
  } catch {
    return null;
  }
}

/**
 * Kill leftovers recorded on disk (after a crash of the parent). A pid is only killed when its live command line
 * still carries the recorded `--encore-lab=<labId>`. Files for dead or foreign pids are deleted and not reported.
 */
export async function reapRegistered(registryDir: string, filter: { runId?: string }): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(registryDir);
  } catch {
    return [];
  }
  const killed: string[] = [];
  for (const name of names.filter((n) => n.endsWith(".json")).sort(compareCodeUnits)) {
    const file = join(registryDir, name);
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      continue;
    }
    const entry = parseEntry(text);
    if (!entry) continue;
    if (filter.runId !== undefined && entry.labels.runId !== filter.runId) continue;
    const args = await commandLine(entry.pid);
    if (args !== null && args.includes(`--encore-lab=${entry.labels.labId}`)) {
      try {
        process.kill(entry.pid, "SIGKILL");
      } catch {
        // already gone
      }
      if (await waitForPidGone(entry.pid, 5000)) {
        killed.push(`pid ${entry.pid} (${entry.labels.role} ${entry.labels.labId}, run ${entry.labels.runId})`);
      }
    }
    await rm(file, { force: true });
  }
  return killed;
}
