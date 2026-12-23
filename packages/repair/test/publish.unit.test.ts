import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Candidate, Finding } from "@encore/contracts";
import { findingMarker } from "../src/pr.ts";
import type { GitHubPort, PullRequestRef } from "../src/pr.ts";
import { createGhPort, findGh, ghRunner, publishBody, publishBranch, publishCandidate, repoOfRemote } from "../src/publish.ts";
import type { GhRunner } from "../src/publish.ts";
import { newCandidate } from "../src/repair.ts";
import { gitSync, makeFixtureRepo } from "./helpers.ts";
import type { FixtureRepo } from "./helpers.ts";

vi.setConfig({ testTimeout: 20_000 });

const FINDING = "fnd_test0001";
const BRANCH = `encore/repair/${FINDING}`;
const REPO = "acme/shop";
let fx: FixtureRepo;
let bare: string;

beforeEach(() => {
  fx = makeFixtureRepo();
  bare = path.join(path.dirname(fx.repoTop), "remote.git");
  gitSync(fx.repoTop, ["init", "-q", "--bare", bare]);
  gitSync(fx.repoTop, ["remote", "add", "origin", `https://github.com/${REPO}.git`]);
  gitSync(bare, ["fetch", "-q", fx.repoTop, "main:main"]);
});
afterEach(() => fx.cleanup());

const refs = (): string[] => gitSync(bare, ["for-each-ref", "--format=%(refname:short) %(objectname)"]).split("\n");

/** A commit on top of `parent` that is on no branch of its own remote. */
function commit(parent: string, text: string, message = "fix(checkout): repair"): string {
  gitSync(fx.repoTop, ["checkout", "-q", "--detach", parent]);
  fs.writeFileSync(path.join(fx.sourceDir, "src", "worker.ts"), text);
  gitSync(fx.repoTop, ["commit", "-q", "-am", message]);
  return gitSync(fx.repoTop, ["rev-parse", "HEAD"]);
}

function candidate(sha: string | null, over: Partial<Candidate> = {}): Candidate {
  const req = { runId: "run_test0001", findingId: FINDING, candidateId: "cand_test0001", attempt: 1, baseSha: fx.baseSha };
  const rest = { repoRoot: "/x", sandboxRoot: "/y", editablePaths: [], protectedPaths: [], evidencePacket: "", timeoutS: 1 };
  return { ...newCandidate({ ...req, ...rest }), candidateSha: sha, ...over };
}

function hub(initial: PullRequestRef[] = [], failCreates = 0) {
  const prs = [...initial];
  let creates = 0;
  const github: GitHubPort = {
    listPullRequests: async (q) => prs.filter((p) => p.headBranch === q.head),
    createDraftPullRequest: async (p) => {
      creates += 1;
      if (creates <= failCreates) throw new Error("the process stopped before the pull request was made");
      const pr = {
        number: prs.length + 1,
        url: `https://github.com/${p.repo}/pull/${prs.length + 1}`,
        headBranch: p.head,
        draft: true,
        body: p.body,
        state: "open" as const,
      };
      prs.push(pr);
      return pr;
    },
  };
  return { github, prs, creates: () => creates };
}
const pr = (over: Partial<PullRequestRef>): PullRequestRef => ({
  number: 9,
  url: `https://github.com/${REPO}/pull/9`,
  headBranch: BRANCH,
  draft: true,
  body: findingMarker(FINDING),
  state: "open",
  ...over,
});
const publish = (c: Candidate, github: GitHubPort, repo = REPO) =>
  publishCandidate({ sourceDir: fx.sourceDir, repo, github }, { candidate: c, body: "facts" });

/** The remote keeps its GitHub address, but a `git` in front of the real one sends every transfer to the local directory. */
function realAddress(): void {
  const shim = path.join(path.dirname(fx.repoTop), "bin");
  fs.mkdirSync(shim);
  const git = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
  const script = `#!/bin/sh
echo "$@" >> "${shim}/log"
case "$1" in
  ls-remote|push) exec "${git}" -c "url.${bare}.insteadOf=https://github.com/${REPO}.git" "$@";;
  *) exec "${git}" "$@";;
esac
`;
  fs.writeFileSync(path.join(shim, "git"), script, { mode: 0o755 });
  vi.stubEnv("PATH", `${shim}:${process.env.PATH ?? ""}`);
}
const gitLog = (): string => fs.readFileSync(path.join(path.dirname(fx.repoTop), "bin", "log"), "utf8");

describe("publishCandidate", () => {
  beforeEach(realAddress);
  afterEach(() => vi.unstubAllEnvs());

  it("pushes the exact commit to the repair branch only and opens one draft", async () => {
    const sha = commit(fx.baseSha, "export const a = 1;\n");
    gitSync(fx.repoTop, ["tag", "-a", "v1", "-m", "v1"]);
    const h = hub();
    const first = await publish(candidate(sha), h.github);
    expect(first).toEqual({ number: 1, url: `https://github.com/${REPO}/pull/1`, branch: BRANCH });
    expect(refs()).toEqual([`${BRANCH} ${sha}`, `main ${fx.baseSha}`]);
    expect(h.prs[0]?.body).toContain(findingMarker(FINDING));
    expect(h.prs[0]?.body).toContain("Do not merge without human review.");

    expect(await publish(candidate(sha), h.github)).toEqual(first);
    expect(h.creates()).toBe(1);
    const pushes = gitLog()
      .split("\n")
      .filter((l) => l.startsWith("push"));
    expect(pushes).toEqual([`push --no-follow-tags origin ${sha}:refs/heads/${BRANCH}`]);
  });

  it("after a crash between the push and the pull request, makes the pull request once", async () => {
    const sha = commit(fx.baseSha, "export const a = 1;\n");
    const h = hub([], 1);
    await expect(publish(candidate(sha), h.github)).rejects.toThrow(/process stopped/);
    expect(refs()).toContain(`${BRANCH} ${sha}`);
    expect(h.prs).toHaveLength(0);
    expect((await publish(candidate(sha), h.github)).number).toBe(1);
    expect(h.prs).toHaveLength(1);
    expect(
      gitLog()
        .split("\n")
        .filter((l) => l.startsWith("push")),
    ).toHaveLength(1);
  });

  it("puts attempt 2 on the same pull request", async () => {
    const one = commit(fx.baseSha, "export const a = 1;\n");
    const two = commit(one, "export const a = 2;\n");
    const h = hub();
    await publish(candidate(one), h.github);
    expect((await publish(candidate(two, { attempt: 2 }), h.github)).number).toBe(1);
    expect(refs()).toContain(`${BRANCH} ${two}`);
    expect(h.creates()).toBe(1);
  });

  it("does not overwrite other work on the branch", async () => {
    const other = commit(fx.baseSha, "export const other = 1;\n");
    gitSync(bare, ["fetch", "-q", fx.repoTop, `${other}:refs/heads/${BRANCH}`]);
    const sha = commit(fx.baseSha, "export const a = 1;\n");
    await expect(publish(candidate(sha), hub().github)).rejects.toThrow(/holds other work/);
    expect(refs()).toContain(`${BRANCH} ${other}`);
  });

  it.each([
    ["closed", pr({ state: "closed" }), /is closed/],
    ["merged", pr({ state: "merged" }), /is merged/],
    ["not from Encore", pr({ body: "by hand" }), /not from Encore/],
  ])("stops when the pull request of the branch is %s", async (_, existing, message) => {
    const h = hub([existing]);
    await expect(publish(candidate(commit(fx.baseSha, "export const a = 1;\n")), h.github)).rejects.toThrow(message);
    expect(h.creates()).toBe(0);
    expect(refs()).toEqual([`main ${fx.baseSha}`]);
  });

  it("does not publish commits of the source branch that are only on this machine", async () => {
    const local = commit(fx.baseSha, "export const local = 1;\n");
    const sha = commit(local, "export const a = 1;\n");
    await expect(publish(candidate(sha, { parentSha: local }), hub().github)).rejects.toThrow(/not on origin\/main/);
    expect(refs()).toEqual([`main ${fx.baseSha}`]);
  });

  it("does not push a credential or a path of this machine, in the patch or in the message", async () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    const cases: [string, string, RegExp][] = [
      [`export const t = "${token}";\n`, "fix", /credential/],
      ["export const a = 1;\n", `fix\n\n- used ${token}`, /credential/],
      ["export const a = 1;\n", `fix\n\n- see ${os.homedir()}/notes`, /home directory/],
    ];
    for (const [text, message, error] of cases)
      await expect(publish(candidate(commit(fx.baseSha, text, message)), hub().github)).rejects.toThrow(error);
    expect(refs()).toEqual([`main ${fx.baseSha}`]);
  });

  it("checks the repository, the commit and the draft state", async () => {
    const sha = commit(fx.baseSha, "export const a = 1;\n");
    await expect(publish(candidate(null), hub().github)).rejects.toThrow(/no commit/);
    await expect(publish(candidate(sha), hub().github, "bad")).rejects.toThrow(/owner\/name/);
    await expect(publish(candidate(sha), hub().github, "acme/other")).rejects.toThrow(/not the GitHub repository acme\/other/);
    expect(refs()).toEqual([`main ${fx.baseSha}`]);
    const github = { ...hub().github, createDraftPullRequest: async () => pr({ draft: false }) };
    await expect(publish(candidate(sha), github)).rejects.toThrow(/non-draft/);
  });
});

describe("names and text", () => {
  it("uses one branch for each finding and refuses anything else", () => {
    expect(publishBranch(FINDING)).toBe(BRANCH);
    expect(() => publishBranch("../main")).toThrow();
  });

  it.each([
    ["https://github.com/a/b.git", "a/b"],
    ["https://user@github.com/a/b", "a/b"],
    ["git@github.com:a/b.git\n", "a/b"],
    ["ssh://git@github.com/a/b.git", "a/b"],
    ["https://github.com.evil.test/a/b", null],
    ["/tmp/a/b.git", null],
  ])("the repository of %j is %j", (url, repo) => {
    expect(repoOfRemote(url)).toBe(repo);
  });

  it("the description holds recorded facts and no model text", () => {
    const finding = {
      fingerprint: "checkout:h2:x:single",
      violatedInvariants: ["one-charge-per-order"],
      summary: "@someone MODEL TEXT",
    } as unknown as Finding;
    const c = candidate("a".repeat(40), {
      editor: { ...candidate(null).editor, summary: "@someone MODEL TEXT" },
      regressionTest: { path: "test/regression/x.test.ts", failsOnBaseline: true, passesOnCandidate: true },
      verification: [
        { caseId: "case_test0001", attempt: 1, verdict: "pass" },
        { caseId: "case_test0002", attempt: 1, verdict: "pass" },
      ],
    });
    const text = publishBody(c, finding);
    expect(text).toContain("checkout:h2:x:single");
    expect(text).toContain("passed: 2 of 2");
    expect(text).toContain("on the original code: fails; on the repair: passes");
    expect(text).not.toContain("MODEL TEXT");
    expect(publishBody(candidate(null), null)).toContain("`none`; on the original code: not shown; on the repair: not shown");
  });
});

describe("gh client", () => {
  const raw = (over: object = {}) => ({
    number: 4,
    html_url: "https://github.com/a/b/pull/4",
    draft: true,
    body: null,
    state: "open",
    merged_at: null,
    head: { ref: BRANCH },
    ...over,
  });

  it("lists the pull requests of the branch in this repository, in every state", async () => {
    const calls: string[][] = [];
    const answer = [
      raw(),
      raw({ state: "closed", body: "x" }),
      raw({ state: "closed", merged_at: "2026-12-21" }),
      raw({ head: { ref: "other" } }),
    ];
    const gh: GhRunner = async (args) => (calls.push(args), JSON.stringify(answer));
    const list = await createGhPort(gh).listPullRequests({ repo: "a/b", head: BRANCH });
    expect(list.map((p) => p.state)).toEqual(["open", "closed", "merged"]);
    expect(list[0]).toMatchObject({ number: 4, draft: true, body: "", headBranch: BRANCH });
    const [api, url = ""] = calls[0] ?? [];
    expect(api).toBe("api");
    expect(Object.fromEntries(new URL(url, "https://x.test").searchParams)).toEqual({ head: `a:${BRANCH}`, state: "all", per_page: "100" });
  });

  it("creates a draft with the text on standard input", async () => {
    let seen: { args: string[]; stdin?: string } | null = null;
    const gh: GhRunner = async (args, stdin) => ((seen = { args, stdin: stdin ?? "" }), JSON.stringify(raw()));
    await createGhPort(gh).createDraftPullRequest({ repo: "a/b", head: BRANCH, base: "main", title: "t", body: "b" });
    expect(seen).toEqual({
      args: ["api", "--method", "POST", "repos/a/b/pulls", "--input", "-"],
      stdin: JSON.stringify({ title: "t", body: "b", head: BRANCH, base: "main", draft: true }),
    });
  });

  it("refuses an unexpected answer", async () => {
    const port = (text: string) => createGhPort(async () => text);
    await expect(port("{}").listPullRequests({ repo: "a/b", head: BRANCH })).rejects.toThrow(/unexpected list/);
    await expect(port("[{}]").listPullRequests({ repo: "a/b", head: BRANCH })).rejects.toThrow(/unexpected pull request/);
  });

  it("runs gh with its arguments and reports its error without a credential", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "encore-gh-"));
    const token = `ghp_${"a1B2".repeat(9)}`;
    const script = `#!/bin/sh\nif [ "$1" = fail ]; then echo "bad ${token}" >&2; exit 1; fi\necho "$1:$(cat)"\n`;
    fs.writeFileSync(path.join(dir, "gh"), script, { mode: 0o755 });
    const runGh = ghRunner([path.join(dir, "missing"), path.join(dir, "gh")]);
    try {
      expect(await runGh(["a b"], "text")).toBe("a b:text\n");
      const error = await runGh(["fail"]).catch((e: unknown) => String(e));
      expect(error).toContain("gh failed: bad");
      expect(error).not.toContain(token);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says where it looked when gh is not in a known folder", () => {
    expect(() => findGh(["/nonexistent/gh"])).toThrow("the GitHub CLI was not found at /nonexistent/gh");
  });
});
