import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import { FindingId, Sha, finalVerification, plainText, redact } from "@encore/contracts";
import type { Candidate, Finding } from "@encore/contracts";
import { git, gitTopLevel } from "./git.ts";
import { PR_TITLE, findingMarker } from "./pr.ts";
import type { GitHubPort, PullRequestRef } from "./pr.ts";

/** A refusal or failure that a person has to read. The candidate stays local or keeps its earlier pull request. */
export class PublishError extends Error {
  override name = "PublishError";
}

export interface PublishConfig {
  /** A directory in the checkout that holds the candidate commits. */
  sourceDir: string;
  /** owner/name. The `origin` remote must be this repository. */
  repo: string;
  github: GitHubPort;
  baseBranch?: string;
}

export interface PublishInput {
  candidate: Pick<Candidate, "findingId" | "candidateSha" | "parentSha" | "attempt">;
  body: string;
}

export interface Published {
  number: number;
  url: string;
  branch: string;
}

const REMOTE = "origin";
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const NETWORK_MS = 120_000;

/** One branch for each finding. Attempt 2 is a commit on top of attempt 1, so it is a plain push to the same pull request. */
export function publishBranch(findingId: string): string {
  return `encore/repair/${FindingId.parse(findingId)}`;
}

/** `owner/name` of a GitHub remote URL, or null. */
export function repoOfRemote(url: string): string | null {
  return /^(?:https:\/\/(?:[^/@]+@)?|ssh:\/\/git@|git@)github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url.trim())?.[1] ?? null;
}

async function remoteHead(top: string, branch: string): Promise<string | null> {
  const r = await git(top, ["ls-remote", REMOTE, `refs/heads/${branch}`], { timeoutMs: NETWORK_MS });
  return r.stdout.split(/\s/)[0] || null;
}

async function isAncestor(top: string, older: string, newer: string): Promise<boolean> {
  return (await git(top, ["merge-base", "--is-ancestor", older, newer], { allowFail: true })).code === 0;
}

/** A commit is public after a push, so its message and patch must hold no credential and no path of this machine. */
async function assertPublic(top: string, from: string, sha: string): Promise<void> {
  const range = `${from}..${sha}`;
  const messages = (await git(top, ["log", "--format=%B", range])).stdout.split("\n");
  const patch = (await git(top, ["log", "--no-color", "--no-ext-diff", "--format=", "-p", range])).stdout.split("\n");
  const added = [...messages, ...patch.filter((l) => l.startsWith("+"))];
  const home = os.homedir();
  if (added.some((l) => redact(l) !== l)) throw new PublishError("the commit holds text that looks like a credential; it was not pushed");
  if (added.some((l) => l.includes(home))) throw new PublishError("the commit names the home directory of this machine; it was not pushed");
}

/**
 * Push the exact candidate commit to its repair branch and open one draft pull request.
 * Safe to repeat after a crash at any point: the branch and the pull request are looked up before they are made.
 * It never forces a push, never merges and never pushes another ref.
 */
export async function publishCandidate(cfg: PublishConfig, input: PublishInput): Promise<Published> {
  const { repo, github } = cfg;
  const baseBranch = cfg.baseBranch ?? "main";
  const { findingId, candidateSha } = input.candidate;
  const branch = publishBranch(findingId);
  if (!Sha.safeParse(candidateSha).success || candidateSha === null) throw new PublishError("the candidate has no commit to publish");
  if (!REPO_PATTERN.test(repo)) throw new PublishError("ENCORE_GITHUB_REPO must be owner/name");
  const top = await gitTopLevel(cfg.sourceDir);
  const origin = repoOfRemote((await git(top, ["remote", "get-url", "--push", REMOTE])).stdout);
  if (origin?.toLowerCase() !== repo.toLowerCase()) throw new PublishError(`the ${REMOTE} remote is not the GitHub repository ${repo}`);

  // Another person's decision about an earlier pull request stands: a closed or merged one is not opened again.
  const find = async (): Promise<PullRequestRef | null> => {
    const all = await github.listPullRequests({ repo, head: branch });
    const mine = all.filter((p) => p.body.includes(findingMarker(findingId)));
    const open = mine.find((p) => p.state === "open");
    if (open) return open;
    const other = mine[0] ?? all.find((p) => p.state === "open");
    if (other) throw new PublishError(`pull request #${other.number} on ${branch} is ${mine[0] ? other.state : "not from Encore"}`);
    return null;
  };
  const existing = await find();

  const remote = await remoteHead(top, branch);
  if (remote !== candidateSha) {
    const base = await remoteHead(top, baseBranch);
    // Otherwise the pull request would also publish commits that exist only on this machine.
    if (base === null || !(await isAncestor(top, input.candidate.parentSha, base)))
      throw new PublishError(`the source revision is not on ${REMOTE}/${baseBranch}; push or fetch it first`);
    if (remote !== null && !(await isAncestor(top, remote, candidateSha)))
      throw new PublishError(`${branch} on ${REMOTE} holds other work; it was not overwritten`);
    await assertPublic(top, input.candidate.parentSha, candidateSha);
    // No "+" and no --force: git itself refuses anything but a fast-forward.
    await git(top, ["push", "--no-follow-tags", REMOTE, `${candidateSha}:refs/heads/${branch}`], { timeoutMs: NETWORK_MS });
  }
  const pr =
    existing ?? (await github.createDraftPullRequest({ repo, head: branch, base: baseBranch, title: PR_TITLE, body: bodyOf(input) }));
  if (!existing && !pr.draft) throw new PublishError(`GitHub returned pull request #${pr.number} as non-draft`);
  return { number: pr.number, url: pr.url, branch };
}

function bodyOf({ candidate, body }: PublishInput): string {
  return `${body}\n\n${findingMarker(candidate.findingId)}\n\nDraft created by Encore. Awaiting checks. Do not merge without human review.`;
}

/** Only recorded facts: no model text, so nothing in it can address people or repeat private text. */
export function publishBody(candidate: Candidate, finding: Finding | null): string {
  const replays = finalVerification(candidate);
  const test = candidate.regressionTest;
  const outcome = (value: boolean | null, word: string): string => (value === true ? word : "not shown");
  const passed = replays.filter((v) => v.verdict === "pass").length;
  const lines = [
    `Encore reproduced a failure in the example checkout worker, and this is the candidate repair for \`${candidate.findingId}\`.`,
    "",
    ...(finding
      ? [`- Failure: \`${finding.fingerprint}\`, violated: ${finding.violatedInvariants.map((v) => `\`${v}\``).join(", ")}`]
      : []),
    `- Regression test: \`${test.path ?? "none"}\`; on the original code: ${outcome(test.failsOnBaseline, "fails")}; on the repair: ${outcome(test.passesOnCandidate, "passes")}`,
    `- Independent replays of attempt ${candidate.attempt} that passed: ${passed} of ${replays.length}`,
    "- SonarQube Cloud checks the exact commit of this branch. A failed gate gives one more attempt on the same branch.",
  ];
  return plainText(lines.join("\n"), 4000);
}

export type GhRunner = (args: string[], stdin?: string) => Promise<string>;

const GH_PATHS = ["/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/usr/bin/gh", "/home/linuxbrew/.linuxbrew/bin/gh"];

/** The absolute path of `gh`. `PATH` is not searched, because a program in one of its folders could take the place of `gh`. */
export function findGh(paths: readonly string[] = GH_PATHS): string {
  const found = paths.find((p) => existsSync(p));
  if (!found) throw new PublishError(`the GitHub CLI was not found at ${paths.join(", ")}`);
  return found;
}

/** `gh` with an argument array. It uses the login that `gh` already has; Encore reads no GitHub token. */
export const ghRunner =
  (paths?: readonly string[]): GhRunner =>
  (args, stdin) =>
    new Promise((resolve, reject) => {
      const child = execFile(
        findGh(paths),
        args,
        { timeout: NETWORK_MS, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err) reject(new Error(plainText(`gh failed: ${(stderr || err.message).trim()}`, 400)));
          else resolve(stdout);
        },
      );
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(stdin ?? "");
    });

function toRef(v: unknown): PullRequestRef {
  const p = v as {
    number?: unknown;
    html_url?: unknown;
    draft?: unknown;
    body?: unknown;
    state?: unknown;
    merged_at?: unknown;
    head?: { ref?: unknown };
  };
  if (typeof p?.number !== "number" || typeof p.html_url !== "string" || typeof p.head?.ref !== "string")
    throw new Error("GitHub returned an unexpected pull request");
  return {
    number: p.number,
    url: p.html_url,
    headBranch: p.head.ref,
    draft: p.draft === true,
    body: typeof p.body === "string" ? p.body : "",
    state: p.merged_at ? "merged" : p.state === "open" ? "open" : "closed",
  };
}

export function createGhPort(gh: GhRunner = ghRunner()): GitHubPort {
  return {
    async listPullRequests({ repo, head }) {
      // The owner prefix keeps a fork's branch of the same name out.
      const query = new URLSearchParams({ head: `${repo.split("/")[0] ?? ""}:${head}`, state: "all", per_page: "100" });
      const list: unknown = JSON.parse(await gh(["api", `repos/${repo}/pulls?${query.toString()}`]));
      if (!Array.isArray(list)) throw new Error("GitHub returned an unexpected list of pull requests");
      return list.map(toRef).filter((p) => p.headBranch === head);
    },
    async createDraftPullRequest({ repo, head, base, title, body }) {
      const input = JSON.stringify({ title, body, head, base, draft: true });
      return toRef(JSON.parse(await gh(["api", "--method", "POST", `repos/${repo}/pulls`, "--input", "-"], input)));
    },
  };
}
