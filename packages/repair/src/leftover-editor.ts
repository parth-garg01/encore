import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const STEP_MS = 5000;
const POLL_MS = 100;
/** `ps` gives the start time in whole seconds, and Linux derives it from the boot time. */
const START_SLACK_MS = 2000;

/** Written directly after the spawn, removed when the editor has ended. The pid is also the process group. */
export interface EditorRecord {
  pid: number;
  /** The process started between these two times (epoch ms). */
  spawnedFrom: number;
  spawnedTo: number;
}

interface Row {
  pid: number;
  ppid: number;
  pgid: number;
  startedAt: number;
  command: string;
}

/** An earlier editor may still be able to write to the worktree; a second one must not start. */
export class LeftoverEditorError extends Error {
  override name = "LeftoverEditorError";
  constructor(detail: string) {
    super(`an earlier editor of this attempt is not confirmed gone: ${detail}`);
  }
}

const ROW = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]{8}\s+\d{4})\s([\s\S]*)$/;

/** Every live process. A zombie cannot write any more, so it counts as gone. */
async function processTable(): Promise<Row[]> {
  const { stdout } = await execFileAsync("ps", ["-axww", "-o", "pid=,ppid=,pgid=,stat=,lstart=,command="], {
    env: { PATH: process.env.PATH ?? "/bin:/usr/bin", LC_ALL: "C", TZ: "UTC" },
    maxBuffer: 64 * 1024 * 1024,
    timeout: 10_000,
  });
  const rows: Row[] = [];
  for (const line of stdout.split("\n")) {
    const m = ROW.exec(line);
    if (!m || m[4]?.startsWith("Z")) continue;
    rows.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      pgid: Number(m[3]),
      startedAt: Date.parse(`${m[5] ?? ""} UTC`),
      command: (m[6] ?? "").trimStart(),
    });
  }
  if (!rows.some((r) => r.pid === process.pid)) throw new LeftoverEditorError("the process list is not readable");
  return rows;
}

function readRecord(file: string): EditorRecord | null {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new LeftoverEditorError(`its record ${file} is not readable`);
  }
  try {
    const r = JSON.parse(text) as Partial<EditorRecord>;
    if (Number.isInteger(r.pid) && Number(r.pid) > 1 && Number.isFinite(r.spawnedFrom) && Number.isFinite(r.spawnedTo))
      return r as EditorRecord;
  } catch {
    // reported below
  }
  throw new LeftoverEditorError(`its record ${file} is damaged`);
}

/** Pids of the live editors of a run, whichever controller started them. */
export async function runningEditors(runDir: string): Promise<number[]> {
  const prompt = ` --prompt @${path.resolve(runDir, "repairs")}${path.sep}`;
  return (await processTable()).filter((r) => r.command.includes(prompt)).map((r) => r.pid);
}

/**
 * Stop an editor that outlived its controller, with every process it started, and confirm that they are gone. Call it before
 * the worktree is made again. Throws LeftoverEditorError when that cannot be confirmed.
 *
 * The prompt file and worktree in the command line are unique to one attempt, so the command identifies the editor also when
 * the controller died before it wrote the record. The record adds what the command cannot show: a leader that is gone while
 * its group still works. A recorded pid with another start time was reused, and a pid is not reused while its group exists.
 */
export async function stopLeftoverEditor(o: { recordFile: string; promptFile: string; cwd: string }): Promise<number[]> {
  const record = readRecord(o.recordFile);
  const isEditor = (r: Row): boolean =>
    r.pid !== process.pid && r.command.includes(` --prompt @${o.promptFile} `) && `${r.command} `.includes(` -C ${o.cwd} `);
  const key = (r: Row): string => `${r.pid}@${r.startedAt}`;

  let rows = await processTable();
  const recorded = record && rows.find((r) => r.pid === record.pid);
  if (record && recorded && !isEditor(recorded)) {
    const sameStart = recorded.startedAt >= record.spawnedFrom - START_SLACK_MS && recorded.startedAt <= record.spawnedTo + START_SLACK_MS;
    if (sameStart) throw new LeftoverEditorError(`pid ${record.pid} has its start time but another command`);
  }
  const groupReused = recorded !== null && recorded !== undefined && !isEditor(recorded);

  /** Identified by pid and start time, so that a reused pid is never signalled. */
  const targets = new Set<string>();
  const addFamily = (): void => {
    const pids = new Set<number>();
    for (const r of rows) {
      if (!isEditor(r) && !targets.has(key(r))) continue;
      targets.add(key(r));
      pids.add(r.pid);
    }
    for (let size = -1; size !== pids.size;) {
      size = pids.size;
      for (const r of rows) {
        // Real editors start their model process in a group of its own, so the group alone is not enough.
        if (pids.has(r.pid) || r.pid === process.pid || !(pids.has(r.ppid) || pids.has(r.pgid))) continue;
        targets.add(key(r));
        pids.add(r.pid);
      }
    }
  };
  const living = (): Row[] => rows.filter((r) => targets.has(key(r)));
  const leaderless = (): Row[] =>
    record && !groupReused ? rows.filter((r) => r.pgid === record.pid && r.pid !== record.pid && !targets.has(key(r))) : [];

  addFamily();
  const stopped = living().map((r) => r.pid);
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    const until = Date.now() + STEP_MS;
    const signalled = new Set<string>();
    while (living().length + leaderless().length > 0 && Date.now() < until) {
      for (const r of living()) {
        if (signalled.has(key(r))) continue;
        signalled.add(key(r));
        try {
          process.kill(r.pid, signal);
        } catch {
          // gone already, or not ours: the next process list decides
        }
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      rows = await processTable();
      addFamily();
    }
  }
  const left = [...living(), ...leaderless()].map((r) => r.pid);
  if (left.length > 0) throw new LeftoverEditorError(`still running: pid ${left.join(", ")}`);
  fs.rmSync(o.recordFile, { force: true });
  return stopped;
}
