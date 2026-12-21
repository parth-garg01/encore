import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { redact } from "@encore/contracts";

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface GitOptions {
  /** Return non-zero exits instead of throwing. Spawn errors, timeouts and buffer overflows always throw. */
  allowFail?: boolean;
  timeoutMs?: number;
}

const MAX_BUFFER = 32 * 1024 * 1024;

/** Run `git <args>` in `cwd` with an argument array (never a shell string). */
export function git(cwd: string, args: string[], opts: GitOptions = {}): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      { cwd, maxBuffer: MAX_BUFFER, timeout: opts.timeoutMs, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
      (err, stdout, stderr) => {
        const out = String(stdout ?? "");
        const errText = String(stderr ?? "");
        let code = 0;
        if (err) {
          const c = (err as { code?: unknown }).code;
          if (typeof c !== "number") {
            reject(new Error(redact(`git ${args.join(" ")} failed: ${err.message}`)));
            return;
          }
          code = c;
        }
        if (code !== 0 && !opts.allowFail) {
          reject(new Error(redact(`git ${args.join(" ")} exited with ${code}: ${(errText || out).trim().slice(0, 1000)}`)));
          return;
        }
        resolve({ code, stdout: out, stderr: errText });
      },
    );
  });
}

export async function gitTopLevel(dir: string): Promise<string> {
  const r = await git(dir, ["rev-parse", "--show-toplevel"]);
  return r.stdout.trim();
}

export async function revParse(cwd: string, ref: string): Promise<string> {
  const r = await git(cwd, ["rev-parse", "--verify", `${ref}^{commit}`]);
  return r.stdout.trim();
}

/** Branch used for one repair attempt. */
export function repairBranch(findingId: string, attempt: number): string {
  return `encore/repair/${findingId}/a${attempt}`;
}

async function branchExists(repoTop: string, branch: string): Promise<boolean> {
  const r = await git(repoTop, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { allowFail: true });
  return r.code === 0;
}

/**
 * Create an isolated worktree on a new branch at `startSha`. A branch left over from an interrupted run is
 * reused (reset to `startSha`) after stale worktree registrations are pruned.
 */
export async function addWorktree(repoTop: string, dir: string, branch: string, startSha: string): Promise<void> {
  await git(repoTop, ["worktree", "prune"], { allowFail: true });
  if (fs.existsSync(dir)) await removeWorktree(repoTop, dir);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  if (await branchExists(repoTop, branch)) {
    await git(repoTop, ["worktree", "add", "-B", branch, dir, startSha]);
  } else {
    await git(repoTop, ["worktree", "add", "-b", branch, dir, startSha]);
  }
}

/** Disposable detached worktree (used for the baseline regression check). */
export async function addDetachedWorktree(repoTop: string, dir: string, sha: string): Promise<void> {
  await git(repoTop, ["worktree", "prune"], { allowFail: true });
  if (fs.existsSync(dir)) await removeWorktree(repoTop, dir);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  await git(repoTop, ["worktree", "add", "--detach", dir, sha]);
}

export async function removeWorktree(repoTop: string, dir: string): Promise<void> {
  await git(repoTop, ["worktree", "remove", "--force", dir], { allowFail: true });
  fs.rmSync(dir, { recursive: true, force: true });
  await git(repoTop, ["worktree", "prune"], { allowFail: true });
}

export async function deleteBranch(repoTop: string, branch: string): Promise<void> {
  await git(repoTop, ["branch", "-D", branch], { allowFail: true });
}

/**
 * Full patch of the working tree against `baseSha`, including new untracked files and binary changes.
 * `git add -N` (intent-to-add) records new paths in the index without staging their content, so they show up in `git diff`.
 */
export async function diffAgainst(cwd: string, baseSha: string): Promise<string> {
  await git(cwd, ["add", "-N", "."]);
  const r = await git(cwd, [
    "-c",
    "core.quotepath=off",
    "diff",
    "--binary",
    "--no-color",
    "--no-ext-diff",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    baseSha,
  ]);
  return r.stdout;
}

/** Discard every change (tracked and untracked, keeping node_modules) and return to `sha`. */
export async function resetHard(cwd: string, sha: string): Promise<void> {
  await git(cwd, ["reset", "--hard", sha]);
  await git(cwd, ["clean", "-fdx", "-e", "node_modules"]);
}

/**
 * Stage everything and commit with the repository's existing identity and signing configuration.
 * Returns the new HEAD SHA (the current HEAD when there was nothing to commit).
 */
export async function commitAll(cwd: string, message: string): Promise<string> {
  await git(cwd, ["add", "-A"]);
  const staged = await git(cwd, ["diff", "--cached", "--quiet"], { allowFail: true });
  if (staged.code !== 0) await git(cwd, ["commit", "-m", message]);
  return revParse(cwd, "HEAD");
}
