import { readFileSync } from "node:fs";
import type { Candidate } from "@encore/contracts";
import { writeFileAtomic } from "./pending-store.ts";

export const PR_TITLE = "Fix duplicate checkout effects after worker recovery";

export interface PullRequestRef {
  number: number;
  url: string;
  headBranch: string;
  draft: boolean;
  body: string;
  state: "open" | "closed" | "merged";
}

/** Deliberately has no merge method: Encore never merges. */
export interface GitHubPort {
  listPullRequests(q: { repo: string; head: string }): Promise<PullRequestRef[]>;
  createDraftPullRequest(p: { repo: string; head: string; base: string; title: string; body: string }): Promise<PullRequestRef>;
}

export interface PrRecordStore {
  get(key: string): Promise<PullRequestRef | null>;
  put(key: string, pr: PullRequestRef): Promise<void>;
}

function readRecords(filePath: string): Record<string, PullRequestRef> {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    const records = (parsed as { records?: unknown } | null)?.records;
    return typeof records === "object" && records !== null && !Array.isArray(records) ? (records as Record<string, PullRequestRef>) : {};
  } catch {
    return {};
  }
}

/** Local record of created PRs: atomic JSON file. */
export function createFilePrRecordStore(filePath: string): PrRecordStore {
  let chain: Promise<unknown> = Promise.resolve();
  function serial<T>(fn: () => T): Promise<T> {
    const next = chain.then(fn, fn);
    chain = next.catch(() => undefined);
    return next;
  }
  return {
    get: (key) => serial(() => readRecords(filePath)[key] ?? null),
    put: (key, pr) =>
      serial(() => {
        const records = readRecords(filePath);
        records[key] = pr;
        writeFileAtomic(filePath, `${JSON.stringify({ schema: "encore/pr-records/1", records }, null, 2)}\n`);
      }),
  };
}

export interface ReconcileInput {
  env: { ENCORE_PUBLISH?: string; ENCORE_GITHUB_REPO?: string };
  findingId: string;
  candidate: Candidate;
  baseBranch: string;
  body: string;
  github: GitHubPort | null;
  store: PrRecordStore;
}

export type ReconcileResult =
  { status: "local-patch-only"; reason: string; pr: null } | { status: "reused" | "created"; reason: string; pr: PullRequestRef };

export function findingMarker(findingId: string): string {
  return `<!-- encore-finding: ${findingId} -->`;
}

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function localOnly(reason: string): ReconcileResult {
  return { status: "local-patch-only", reason, pr: null };
}

/**
 * Idempotent draft-PR reconciliation. Never merges. A PR that exists remotely (matched by head branch and the
 * finding marker) is reused even when the local record is missing, so a crash between remote creation and the
 * local write cannot produce a duplicate.
 */
export async function reconcileDraftPr(input: ReconcileInput): Promise<ReconcileResult> {
  const { env, findingId, candidate, baseBranch, body, github, store } = input;
  if (env.ENCORE_PUBLISH !== "true") return localOnly('publishing is off (ENCORE_PUBLISH is not "true"); the patch stays local');
  const repo = env.ENCORE_GITHUB_REPO;
  if (!repo || !REPO_PATTERN.test(repo)) return localOnly("no valid GitHub repository configured (ENCORE_GITHUB_REPO must be owner/name)");
  if (!github) return localOnly("no GitHub access is configured; the patch stays local");
  if (candidate.state !== "ready_for_review") return localOnly(`candidate is ${candidate.state}, not ready_for_review`);
  const branch = candidate.branch;
  if (!branch) return localOnly("candidate has no branch to publish");
  if (!candidate.candidateSha) return localOnly("candidate has no commit SHA to publish");

  const key = `${findingId}:${branch}`;
  const marker = findingMarker(findingId);

  const local = await store.get(key);
  const remote = await github.listPullRequests({ repo, head: branch });
  if (local) {
    const still = remote.find((p) => p.number === local.number && p.state === "open");
    if (still) return { status: "reused", reason: `reused pull request #${still.number} from the local record`, pr: still };
  }

  const existing = remote.find((p) => p.state === "open" && p.body.includes(marker));
  if (existing) {
    await store.put(key, existing);
    return { status: "reused", reason: `found existing pull request #${existing.number} for this finding on ${branch}`, pr: existing };
  }

  const prBody = `${body}\n\n${marker}\n\nDraft created by Encore. Awaiting checks. Do not merge without human review.`;
  const created = await github.createDraftPullRequest({ repo, head: branch, base: baseBranch, title: PR_TITLE, body: prBody });
  await store.put(key, created);
  if (!created.draft) throw new Error(`GitHub returned pull request #${created.number} as non-draft; refusing to treat it as created`);
  return { status: "created", reason: `created draft pull request #${created.number}`, pr: created };
}
