import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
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
  /** Added to the process environment. */
  env?: Record<string, string>;
}

const MAX_BUFFER = 32 * 1024 * 1024;

/** Run `git <args>` in `cwd` with an argument array (never a shell string). */
export function git(cwd: string, args: string[], opts: GitOptions = {}): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        maxBuffer: MAX_BUFFER,
        timeout: opts.timeoutMs,
        encoding: "utf8",
        env: { ...process.env, ...opts.env, GIT_TERMINAL_PROMPT: "0" },
      },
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
  // A locked registration survives both `remove --force` and `prune`.
  await git(repoTop, ["worktree", "unlock", dir], { allowFail: true });
  // `remove` refuses a worktree whose `.git` file is gone; deleting the directory and pruning covers that.
  await git(repoTop, ["worktree", "remove", "--force", dir], { allowFail: true });
  fs.rmSync(dir, { recursive: true, force: true });
  await git(repoTop, ["worktree", "prune"], { allowFail: true });
}

export async function deleteBranch(repoTop: string, branch: string): Promise<void> {
  await git(repoTop, ["branch", "-D", branch], { allowFail: true });
}

/**
 * The per-worktree git dir. Read it while the worktree is known good and pass it explicitly afterwards: without its
 * `.git` file, a git command run in the worktree silently acts on the repository that contains the directory.
 */
export async function worktreeGitDir(cwd: string): Promise<string> {
  const top = await gitTopLevel(cwd);
  if (fs.realpathSync(top) !== fs.realpathSync(cwd)) throw new Error(`${cwd} is not a git worktree of its own (top level: ${top})`);
  const r = await git(cwd, ["rev-parse", "--absolute-git-dir"]);
  return r.stdout.trim();
}

function pinned(gitDir: string, worktree: string): string[] {
  return [`--git-dir=${gitDir}`, `--work-tree=${worktree}`];
}

export async function headCommit(gitDir: string, worktree: string): Promise<string> {
  const r = await git(worktree, [...pinned(gitDir, worktree), "rev-parse", "--verify", "HEAD^{commit}"]);
  return r.stdout.trim();
}

/**
 * Write the working tree as a tree object and return its SHA. A private index starting from `baseSha` makes the result
 * independent of what is staged or flagged (assume-unchanged) in the worktree's own index.
 */
export async function snapshotTree(gitDir: string, worktree: string, baseSha: string): Promise<string> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "encore-index-"));
  try {
    const opts = { env: { GIT_INDEX_FILE: path.join(tmp, "index") } };
    await git(worktree, [...pinned(gitDir, worktree), "read-tree", baseSha], opts);
    await git(worktree, [...pinned(gitDir, worktree), "add", "-A"], opts);
    const r = await git(worktree, [...pinned(gitDir, worktree), "write-tree"], opts);
    return r.stdout.trim();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Full patch from `baseSha` to `tree`, including new files and binary changes. */
export async function diffTrees(repoTop: string, baseSha: string, tree: string): Promise<string> {
  const r = await git(repoTop, [
    "-c",
    "core.quotepath=off",
    "diff",
    "--binary",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    baseSha,
    tree,
  ]);
  return r.stdout;
}

export async function changedPaths(repoTop: string, from: string, to: string): Promise<string[]> {
  const r = await git(repoTop, ["-c", "core.quotepath=off", "diff", "--name-only", "--no-renames", from, to]);
  return r.stdout.split("\n").filter((l) => l !== "");
}

/** Make the index and files of a worktree equal `tree`. Ignored files are not touched: start from a new worktree. */
export async function checkOutTree(gitDir: string, worktree: string, tree: string): Promise<void> {
  await git(worktree, [...pinned(gitDir, worktree), "read-tree", "--reset", "-u", tree]);
}

/** Throw unless `worktree` is a checkout of `sha` with no modified, untracked or git-ignored file. */
export async function assertCleanCheckout(worktree: string, sha: string): Promise<void> {
  const gitDir = await worktreeGitDir(worktree);
  const head = await headCommit(gitDir, worktree);
  if (head !== sha) throw new Error(`${worktree} is at ${head}, not at ${sha}`);
  const r = await git(worktree, [...pinned(gitDir, worktree), "status", "--porcelain", "--ignored", "--untracked-files=all"]);
  const extra = r.stdout.split("\n").filter((l) => l !== "");
  if (extra.length > 0) throw new Error(`${worktree} is not a clean checkout of ${sha}: ${extra.slice(0, 5).join(", ")}`);
}

/**
 * Commit exactly `tree` in a new worktree of `branch` at `startSha` that already holds it (see checkOutTree), using the
 * repository's existing identity and signing configuration. Returns the new HEAD SHA (`startSha` when `tree` holds no
 * change against it).
 */
export async function commitTree(
  repoTop: string,
  worktree: string,
  gitDir: string,
  tree: string,
  startSha: string,
  message: string,
  branch: string,
): Promise<string> {
  const start = await git(repoTop, ["rev-parse", "--verify", `${startSha}^{tree}`]);
  const changed = start.stdout.trim() !== tree;
  // `git commit`, not `commit-tree`: the user's signing configuration must apply.
  if (changed) await git(worktree, [...pinned(gitDir, worktree), "commit", "-m", message]);

  // Hooks run during the commit, so check what actually landed.
  const sha = await revParse(repoTop, `refs/heads/${branch}`);
  const landed = await git(repoTop, ["rev-parse", "--verify", `${sha}^{tree}`]);
  const parents = changed ? (await git(repoTop, ["rev-list", "--parents", "-n", "1", sha])).stdout.trim() : "";
  const parentOk = changed ? parents === `${sha} ${startSha}` : sha === startSha;
  if (landed.stdout.trim() !== tree || !parentOk)
    throw new Error("the committed candidate is not the checked tree on top of the start revision");
  await assertCleanCheckout(worktree, sha);
  return sha;
}
