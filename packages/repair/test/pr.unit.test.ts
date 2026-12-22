import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Candidate } from "@encore/contracts";
import { createFilePrRecordStore, findingMarker, PR_TITLE, reconcileDraftPr } from "../src/pr.ts";
import type { GitHubPort, PrRecordStore, PullRequestRef, ReconcileInput } from "../src/pr.ts";

const FINDING = "fnd_checkout0001";
const OTHER_FINDING = "fnd_checkout0002";
const SHA = "1234567890abcdef1234567890abcdef12345678";
const BRANCH = "encore/fix-checkout";
const ENV = { ENCORE_PUBLISH: "true", ENCORE_GITHUB_REPO: "acme/checkout" };

function candidate(over: Partial<Candidate> = {}): Candidate {
  return {
    schemaVersion: "encore/1",
    runId: "run_20261221T120000Z_test",
    at: "2026-12-21T12:00:00.000Z",
    correlationId: "t",
    candidateId: "cand_0001",
    findingId: FINDING,
    attempt: 1,
    state: "ready_for_review",
    transitions: [],
    parentSha: "a".repeat(40),
    candidateSha: SHA,
    branch: BRANCH,
    patchHash: null,
    patchPath: null,
    changedFiles: [],
    linesChanged: 0,
    editor: { tool: "tirion", sessionId: null, exitCode: 0, outcome: null, durationMs: null, summary: null },
    policyViolations: [],
    regressionTest: { path: null, failsOnBaseline: null, passesOnCandidate: null },
    verification: [],
    gate: null,
    gateHistory: [],
    prUrl: null,
    limitations: [],
    recommendedAction: null,
    ...over,
  };
}

function memStore(opts: { failPuts?: number } = {}): PrRecordStore & { map: Map<string, PullRequestRef>; putAttempts: number } {
  const map = new Map<string, PullRequestRef>();
  let failPuts = opts.failPuts ?? 0;
  const s = {
    map,
    putAttempts: 0,
    async get(key: string) {
      return map.get(key) ?? null;
    },
    async put(key: string, pr: PullRequestRef) {
      s.putAttempts++;
      if (failPuts > 0) {
        failPuts--;
        throw new Error("simulated crash before the local write");
      }
      map.set(key, pr);
    },
  };
  return s;
}

function fakePort(initial: PullRequestRef[] = []) {
  const remote = [...initial];
  const calls: string[] = [];
  const port: GitHubPort = {
    async listPullRequests(q) {
      calls.push("list");
      return remote.filter((p) => p.headBranch === q.head);
    },
    async createDraftPullRequest(p) {
      calls.push("create");
      const pr: PullRequestRef = {
        number: remote.length + 1,
        url: `https://github.example.test/${p.repo}/pull/${remote.length + 1}`,
        headBranch: p.head,
        draft: true,
        body: p.body,
        state: "open",
      };
      remote.push(pr);
      return pr;
    },
  };
  return { port, calls, remote };
}

function input(over: Partial<ReconcileInput> & { port?: GitHubPort | null }): ReconcileInput {
  const { port, ...rest } = over;
  return {
    env: ENV,
    findingId: FINDING,
    candidate: candidate(),
    baseBranch: "main",
    body: "Fixes duplicate effects.",
    github: port === undefined ? null : port,
    store: memStore(),
    ...rest,
  };
}

const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

describe("local-patch-only gates", () => {
  it.each([[undefined], ["1"], ["TRUE"], ["false"], [""]])("does not publish when ENCORE_PUBLISH is %j", async (value) => {
    const f = fakePort();
    const env = { ENCORE_GITHUB_REPO: "acme/checkout", ...(value === undefined ? {} : { ENCORE_PUBLISH: value }) };
    const r = await reconcileDraftPr(input({ env, port: f.port }));
    expect(r.status).toBe("local-patch-only");
    expect(r.pr).toBeNull();
    expect(f.calls).toEqual([]);
  });

  it("stays local when the repo is missing or malformed, the port is null, or the candidate is not ready", async () => {
    const f = fakePort();
    for (const repo of [undefined, "", "noslash", "a/b/c", "a b/c"]) {
      const r = await reconcileDraftPr(input({ env: { ENCORE_PUBLISH: "true", ENCORE_GITHUB_REPO: repo }, port: f.port }));
      expect(r.status).toBe("local-patch-only");
    }
    expect((await reconcileDraftPr(input({ port: null }))).status).toBe("local-patch-only");
    for (const state of ["proposed", "editing", "replaying", "quality_pending", "rejected", "needs_human"] as const) {
      const r = await reconcileDraftPr(input({ candidate: candidate({ state }), port: f.port }));
      expect(r.status).toBe("local-patch-only");
      expect(r.reason).toContain(state);
    }
    expect((await reconcileDraftPr(input({ candidate: candidate({ branch: null }), port: f.port }))).status).toBe("local-patch-only");
    expect((await reconcileDraftPr(input({ candidate: candidate({ candidateSha: null }), port: f.port }))).status).toBe("local-patch-only");
    expect(f.calls).toEqual([]);
  });
});

describe("reconcileDraftPr", () => {
  it("creates one draft PR with the exact title and marker, then reuses it", async () => {
    const f = fakePort();
    const store = memStore();
    const first = await reconcileDraftPr(input({ port: f.port, store }));
    expect(first.status).toBe("created");
    expect(first.pr?.draft).toBe(true);
    expect(first.pr?.body).toContain(findingMarker(FINDING));
    expect(first.pr?.body).toContain("Fixes duplicate effects.");
    expect(first.pr?.body).toContain("Do not merge without human review.");
    expect(findingMarker(FINDING)).toBe(`<!-- encore-finding: ${FINDING} -->`);
    expect(PR_TITLE).toBe("Fix duplicate checkout effects after worker recovery");
    expect(store.map.get(`${FINDING}:${BRANCH}`)?.number).toBe(1);

    const second = await reconcileDraftPr(input({ port: f.port, store }));
    expect(second.status).toBe("reused");
    expect(second.pr?.number).toBe(1);
    expect(f.calls.filter((c) => c === "create")).toHaveLength(1);
  });

  it("passes repo, head, base and title to the port", async () => {
    let seen: unknown = null;
    const f = fakePort();
    const port: GitHubPort = {
      listPullRequests: f.port.listPullRequests,
      async createDraftPullRequest(p) {
        seen = p;
        return f.port.createDraftPullRequest(p);
      },
    };
    await reconcileDraftPr(input({ port, baseBranch: "develop" }));
    expect(seen).toMatchObject({ repo: "acme/checkout", head: BRANCH, base: "develop", title: PR_TITLE });
  });

  it("T19: a crash after remote creation and before the local write does not create a duplicate", async () => {
    const f = fakePort();
    const store = memStore({ failPuts: 1 });
    await expect(reconcileDraftPr(input({ port: f.port, store }))).rejects.toThrow(/simulated crash/);
    expect(f.remote).toHaveLength(1);
    expect(store.map.size).toBe(0);

    const again = await reconcileDraftPr(input({ port: f.port, store }));
    expect(again.status).toBe("reused");
    expect(again.pr?.number).toBe(1);
    expect(store.map.get(`${FINDING}:${BRANCH}`)?.number).toBe(1);
    expect(f.calls.filter((c) => c === "create")).toHaveLength(1);
  });

  it("does not reuse an open PR on the same head that carries another finding's marker or none", async () => {
    const foreign: PullRequestRef[] = [
      {
        number: 5,
        url: "https://github.example.test/acme/checkout/pull/5",
        headBranch: BRANCH,
        draft: true,
        body: findingMarker(OTHER_FINDING),
        state: "open",
      },
      {
        number: 6,
        url: "https://github.example.test/acme/checkout/pull/6",
        headBranch: BRANCH,
        draft: false,
        body: "no marker",
        state: "open",
      },
    ];
    const f = fakePort(foreign);
    const r = await reconcileDraftPr(input({ port: f.port }));
    expect(r.status).toBe("created");
    expect(r.pr?.number).toBe(3);
    expect(r.pr?.body).toContain(findingMarker(FINDING));
    expect(f.calls.filter((c) => c === "create")).toHaveLength(1);
  });

  it("does not reuse a closed PR and creates a new one when the recorded PR is gone", async () => {
    const closed: PullRequestRef = {
      number: 1,
      url: "https://github.example.test/acme/checkout/pull/1",
      headBranch: BRANCH,
      draft: true,
      body: findingMarker(FINDING),
      state: "closed",
    };
    const f = fakePort([closed]);
    const store = memStore();
    store.map.set(`${FINDING}:${BRANCH}`, closed);
    const r = await reconcileDraftPr(input({ port: f.port, store }));
    expect(r.status).toBe("created");
    expect(r.pr?.number).toBe(2);
  });

  it("refuses to report a non-draft PR as created", async () => {
    const f = fakePort();
    const port: GitHubPort = {
      listPullRequests: f.port.listPullRequests,
      async createDraftPullRequest(p) {
        return { ...(await f.port.createDraftPullRequest(p)), draft: false };
      },
    };
    await expect(reconcileDraftPr(input({ port }))).rejects.toThrow(/non-draft/);
  });

  it("only ever calls list and create; the port has no merge method", async () => {
    const f = fakePort();
    expect(typeof (f.port as unknown as { merge?: unknown }).merge).toBe("undefined");
    const store = memStore();
    await reconcileDraftPr(input({ port: f.port, store }));
    await reconcileDraftPr(input({ port: f.port, store }));
    expect(new Set(f.calls)).toEqual(new Set(["list", "create"]));
  });
});

describe("file PR record store", () => {
  it("persists records across instances", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "encore-pr-"));
    tmpDirs.push(dir);
    const file = path.join(dir, "nested", "prs.json");
    const pr: PullRequestRef = {
      number: 3,
      url: "https://github.example.test/x/y/pull/3",
      headBranch: BRANCH,
      draft: true,
      body: "b",
      state: "open",
    };
    const a = createFilePrRecordStore(file);
    expect(await a.get("k")).toBeNull();
    await a.put("k", pr);
    expect(await createFilePrRecordStore(file).get("k")).toEqual(pr);
    expect(await createFilePrRecordStore(file).get("other")).toBeNull();
  });
});
