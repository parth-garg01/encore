import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { GateEvidence } from "@encore/contracts";
import { createFilePendingStore, createMemoryPendingStore } from "../src/pending-store.ts";
import { createSonarClient, followUpPrompt, gateFeedback, sonarConfigFromEnv } from "../src/sonar.ts";
import type { SonarConfig } from "../src/sonar.ts";

const SHA = "1234567890abcdef1234567890abcdef12345678";
const OTHER_SHA = "fedcba0987654321fedcba0987654321fedcba09";
const TOKEN = "squ_supersecrettokenvalue1234567890";
const KEY = "org_checkout";
const NOW = Date.parse("2026-12-21T12:00:00.000Z");

interface Reply {
  status?: number;
  body?: unknown;
  raw?: string;
  throws?: Error;
}
type Route = (url: URL) => Reply;

interface Call {
  method: string;
  path: string;
  search: URLSearchParams;
  auth: string | null;
  href: string;
}

function fakeFetch(routes: Record<string, Route>) {
  const calls: Call[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    calls.push({
      method: init?.method ?? "GET",
      path: url.pathname,
      search: url.searchParams,
      auth: headers.get("authorization"),
      href: url.href,
    });
    const route = routes[url.pathname];
    if (!route) return new Response("not routed", { status: 500 });
    const r = route(url);
    if (r.throws) throw r.throws;
    return new Response(r.raw ?? JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
  }) as typeof fetch;
  return { fetch: impl, calls };
}

function cfg(over: Partial<SonarConfig> = {}): SonarConfig {
  return {
    hostUrl: "https://sonar.example.test/",
    token: TOKEN,
    organization: "org",
    projectKey: KEY,
    clock: () => NOW,
    sleep: async () => {},
    ...over,
  };
}

const analysis = (key: string, revision: string, date = "2026-12-21T11:00:00+0000") => ({ key, date, revision });

const pullRequest = (key: string, sha: string, date = "2026-12-21T11:00:00+0000") => ({
  key,
  branch: "encore/repair/fnd_1",
  status: { qualityGateStatus: "OK" },
  analysisDate: date,
  commit: { sha },
});

function happyRoutes(opts: {
  revision?: string;
  gate?: string;
  conditions?: unknown[];
  issues?: unknown[];
  ceTask?: Record<string, unknown>;
}): Record<string, Route> {
  return {
    "/api/ce/task": () => ({ body: { task: opts.ceTask ?? { status: "SUCCESS", analysisId: "AN1" } } }),
    "/api/project_analyses/search": () => ({ body: { analyses: [analysis("AN1", opts.revision ?? SHA)] } }),
    "/api/project_pull_requests/list": () => ({
      body: { pullRequests: ["7", "9", "12"].map((key) => pullRequest(key, opts.revision ?? SHA)) },
    }),
    "/api/qualitygates/project_status": () => ({
      body: { projectStatus: { status: opts.gate ?? "OK", conditions: opts.conditions ?? [] } },
    }),
    "/api/issues/search": () => ({ body: { issues: opts.issues ?? [] } }),
  };
}

const tmpDirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), "encore-sonar-"));
  tmpDirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

describe("unconfigured client", () => {
  it("returns unavailable naming the missing settings and makes no request", async () => {
    const f = fakeFetch(happyRoutes({}));
    const client = createSonarClient(cfg({ fetch: f.fetch, organization: null, projectKey: "" }));
    expect(client.configured).toBe(false);
    const r = await client.lookup({ sha: SHA });
    expect(r.status).toBe("unavailable");
    expect(r.detail).toContain("organization");
    expect(r.detail).toContain("projectKey");
    expect(r.detail).not.toContain("token");
    expect(f.calls).toHaveLength(0);
    expect(await client.resumePending()).toEqual([]);
  });

  it("rejects an invalid SHA", async () => {
    const client = createSonarClient(cfg({ fetch: fakeFetch({}).fetch }));
    await expect(client.lookup({ sha: "abc123" })).rejects.toThrow(/SHA/);
  });
});

describe("config from env", () => {
  it("defaults the host and reads the SONAR_ variables", () => {
    const c = sonarConfigFromEnv({ SONAR_TOKEN: "t", SONAR_ORGANIZATION: "o", SONAR_PROJECT_KEY: "k" } as NodeJS.ProcessEnv, {
      maxRetries: 1,
    });
    expect(c).toMatchObject({ hostUrl: "https://sonarcloud.io", token: "t", organization: "o", projectKey: "k", maxRetries: 1 });
    expect(sonarConfigFromEnv({ SONAR_HOST_URL: "https://x.test" } as NodeJS.ProcessEnv).hostUrl).toBe("https://x.test");
  });
});

describe("lookup", () => {
  it("maps a passed gate for the exact SHA with conditions and issues", async () => {
    const f = fakeFetch(
      happyRoutes({
        gate: "OK",
        conditions: [{ metricKey: "new_coverage", status: "OK", actualValue: "91.2", errorThreshold: "80" }],
        issues: [
          {
            rule: "typescript:S1854",
            severity: "MINOR",
            message: "Remove this useless assignment",
            component: `${KEY}:src/a.ts`,
            line: 12,
          },
        ],
      }),
    );
    const r = await createSonarClient(cfg({ fetch: f.fetch })).lookup({ sha: SHA, branch: "fix", ceTaskId: "CE1" });
    expect(GateEvidence.safeParse(r).success).toBe(true);
    expect(r).toMatchObject({
      status: "passed",
      revision: SHA,
      projectKey: KEY,
      branch: "fix",
      pullRequest: null,
      analysisId: "AN1",
      url: `https://sonar.example.test/dashboard?id=${KEY}&branch=fix`,
      checkedAt: "2026-12-21T12:00:00.000Z",
    });
    expect(r.conditions).toEqual([{ metric: "new_coverage", status: "OK", actual: "91.2", threshold: "80" }]);
    expect(r.issues).toEqual([
      { rule: "typescript:S1854", severity: "MINOR", message: "Remove this useless assignment", file: "src/a.ts", line: 12 },
    ]);
    expect(f.calls[0]?.search.get("id")).toBe("CE1");
  });

  it("treats ERROR as failed and gateFeedback names the metric, rule, file:line and message", async () => {
    const f = fakeFetch(
      happyRoutes({
        gate: "ERROR",
        conditions: [
          { metricKey: "new_coverage", status: "ERROR", actualValue: "42.0", errorThreshold: "80" },
          { metricKey: "new_bugs", status: "OK", actualValue: "0" },
        ],
        issues: [
          {
            rule: "typescript:S2077",
            severity: "CRITICAL",
            message: "Make sure this SQL is safe",
            component: `${KEY}:src/db/q.ts`,
            line: 33,
          },
        ],
      }),
    );
    const r = await createSonarClient(cfg({ fetch: f.fetch })).lookup({ sha: SHA, branch: "encore/fix" });
    expect(r.status).toBe("failed");
    const text = gateFeedback(r);
    expect(text).toContain("new_coverage");
    expect(text).toContain("42.0");
    expect(text).toContain("80");
    expect(text).not.toContain("new_bugs");
    expect(text).toContain("typescript:S2077 CRITICAL at src/db/q.ts:33: Make sure this SQL is safe");
    const prompt = followUpPrompt(r, SHA);
    expect(prompt).toContain(SHA);
    expect(prompt).toContain("untrusted");
    expect(prompt).toContain("typescript:S2077");
  });

  it("limits issue feedback to 30 and explains non-failed statuses in one line", () => {
    const base = {
      revision: SHA,
      projectKey: KEY,
      branch: null,
      pullRequest: null,
      analysisId: "AN1",
      url: null,
      conditions: [],
      checkedAt: "2026-12-21T12:00:00.000Z",
    };
    const issues = Array.from({ length: 40 }, (_, i) => ({
      rule: `r:${i}`,
      severity: "MAJOR",
      message: `m${i}`,
      file: "f.ts",
      line: i + 1,
    }));
    const failed = GateEvidence.parse({ ...base, status: "failed", issues, detail: "x" });
    const text = gateFeedback(failed);
    expect(text).toContain("r:29 MAJOR at f.ts:30: m29");
    expect(text).not.toContain("r:30 ");
    expect(text).toContain("10 more");
    for (const status of ["pending", "unavailable", "stale", "unverified", "passed"] as const) {
      const g = GateEvidence.parse({ ...base, status, issues: [], detail: "because reasons" });
      expect(gateFeedback(g).split("\n")).toHaveLength(1);
    }
  });

  it("treats WARN as failed and NONE as unverified", async () => {
    const warn = await createSonarClient(cfg({ fetch: fakeFetch(happyRoutes({ gate: "WARN" })).fetch })).lookup({ sha: SHA });
    expect(warn.status).toBe("failed");
    const none = await createSonarClient(cfg({ fetch: fakeFetch(happyRoutes({ gate: "NONE" })).fetch })).lookup({ sha: SHA });
    expect(none.status).toBe("unverified");
    expect(none.detail).toContain("no quality gate is associated");
  });

  it("uses branch parameters (with inNewCodePeriod) or pullRequest parameters and sends only GET with a bearer token", async () => {
    const f = fakeFetch(happyRoutes({ gate: "ERROR" }));
    const client = createSonarClient(cfg({ fetch: f.fetch }));
    await client.lookup({ sha: SHA, branch: "feature/x y" });
    const byBranch = f.calls.filter((c) => c.path !== "/api/ce/task");
    const analyses = byBranch.find((c) => c.path === "/api/project_analyses/search");
    expect(analyses?.search.get("project")).toBe(KEY);
    expect(analyses?.search.get("branch")).toBe("feature/x y");
    expect(analyses?.search.has("pullRequest")).toBe(false);
    expect(analyses?.search.get("ps")).toBe("100");
    expect(analyses?.href).toContain("branch=feature%2Fx+y");
    const issues = byBranch.find((c) => c.path === "/api/issues/search");
    expect(issues?.search.get("branch")).toBe("feature/x y");
    expect(issues?.search.get("inNewCodePeriod")).toBe("true");
    expect(issues?.search.get("resolved")).toBe("false");
    expect(issues?.search.get("ps")).toBe("50");

    f.calls.length = 0;
    await client.lookup({ sha: SHA, pullRequest: "12" });
    // This API accepts pullRequest, but answers with the analyses of the main branch.
    expect(f.calls.some((c) => c.path === "/api/project_analyses/search")).toBe(false);
    const pg = f.calls.find((c) => c.path === "/api/qualitygates/project_status");
    expect(Object.fromEntries(pg?.search ?? [])).toEqual({ projectKey: KEY, pullRequest: "12" });
    const pi = f.calls.find((c) => c.path === "/api/issues/search");
    expect(pi?.search.get("pullRequest")).toBe("12");
    expect(pi?.search.has("inNewCodePeriod")).toBe(false);

    f.calls.length = 0;
    await client.lookup({ sha: SHA });
    const none = f.calls.find((c) => c.path === "/api/project_analyses/search");
    expect(none?.search.has("branch")).toBe(false);
    expect(none?.search.has("pullRequest")).toBe(false);
    expect(f.calls.length).toBeGreaterThan(0);
    expect(f.calls.every((c) => c.method === "GET")).toBe(true);
    expect(f.calls.every((c) => c.auth === `Bearer ${TOKEN}`)).toBe(true);
    expect(f.calls.every((c) => c.href.startsWith("https://sonar.example.test/api/"))).toBe(true);
  });

  it("reports a pending CE task as pending and saves the target in the store", async () => {
    const store = createMemoryPendingStore();
    const f = fakeFetch(happyRoutes({ ceTask: { status: "IN_PROGRESS" } }));
    const r = await createSonarClient(cfg({ fetch: f.fetch, store })).lookup({ sha: SHA, branch: "b", ceTaskId: "CE1" });
    expect(r.status).toBe("pending");
    expect(await store.list()).toEqual([{ sha: SHA, branch: "b", pullRequest: null, ceTaskId: "CE1" }]);
    expect(f.calls.map((c) => c.path)).toEqual(["/api/ce/task"]);
  });

  it("reports failed and canceled CE tasks as failed", async () => {
    const r = await createSonarClient(
      cfg({ fetch: fakeFetch(happyRoutes({ ceTask: { status: "FAILED", errorMessage: "boom in scanner" } })).fetch }),
    ).lookup({ sha: SHA, ceTaskId: "CE1" });
    expect(r.status).toBe("failed");
    expect(r.detail).toBe("analysis task FAILED: boom in scanner");
    const c = await createSonarClient(cfg({ fetch: fakeFetch(happyRoutes({ ceTask: { status: "CANCELED" } })).fetch })).lookup({
      sha: SHA,
      ceTaskId: "CE1",
    });
    expect(c.status).toBe("failed");
    expect(c.detail).toContain("analysis task CANCELED");
  });

  it("reports no analysis at all as pending", async () => {
    const routes = happyRoutes({});
    routes["/api/project_analyses/search"] = () => ({ body: { analyses: [] } });
    const r = await createSonarClient(cfg({ fetch: fakeFetch(routes).fetch })).lookup({ sha: SHA });
    expect(r.status).toBe("pending");
    expect(r.detail).toBe("no analysis for this revision yet");
  });

  it("never certifies a different revision: analyses for another SHA are stale", async () => {
    const routes = happyRoutes({ gate: "OK" });
    routes["/api/project_analyses/search"] = () => ({ body: { analyses: [analysis("MAIN1", OTHER_SHA)] } });
    const f = fakeFetch(routes);
    const r = await createSonarClient(cfg({ fetch: f.fetch })).lookup({ sha: SHA, branch: "main" });
    expect(r.status).toBe("stale");
    expect(r.detail).toBe(`latest analysis MAIN1 is for revision ${OTHER_SHA.slice(0, 8)}, not ${SHA.slice(0, 8)}`);
    expect(r.analysisId).toBeNull();
    expect(f.calls.some((c) => c.path === "/api/qualitygates/project_status")).toBe(false);
  });

  it("picks the analysis whose revision matches among several", async () => {
    const routes = happyRoutes({ gate: "OK" });
    routes["/api/project_analyses/search"] = () => ({
      body: { analyses: [analysis("NEWER", OTHER_SHA, "2026-12-21T11:30:00+0000"), analysis("MINE", SHA, "2026-12-21T11:00:00+0000")] },
    });
    const f = fakeFetch(routes);
    const r = await createSonarClient(cfg({ fetch: f.fetch })).lookup({ sha: SHA });
    expect(r.status).toBe("passed");
    expect(r.analysisId).toBe("MINE");
    expect(f.calls.find((c) => c.path === "/api/qualitygates/project_status")?.search.get("analysisId")).toBe("MINE");
  });

  it("marks a CE task analysis whose revision differs as stale", async () => {
    const routes = happyRoutes({ gate: "OK" });
    routes["/api/project_analyses/search"] = () => ({
      body: { analyses: [analysis("AN1", OTHER_SHA), analysis("AN0", SHA, "2026-12-20T00:00:00+0000")] },
    });
    const r = await createSonarClient(cfg({ fetch: fakeFetch(routes).fetch })).lookup({ sha: SHA, ceTaskId: "CE1" });
    expect(r.status).toBe("stale");
    expect(r.analysisId).toBe("AN1");
  });
});

describe("failure handling", () => {
  it("maps 401 to unavailable and never leaks the token", async () => {
    const routes = happyRoutes({});
    routes["/api/project_analyses/search"] = () => ({ status: 401, body: { errors: [{ msg: `bad token ${TOKEN}` }] } });
    const f = fakeFetch(routes);
    const r = await createSonarClient(cfg({ fetch: f.fetch })).lookup({ sha: SHA });
    expect(r.status).toBe("unavailable");
    expect(r.detail).toBe("SonarQube rejected the token (HTTP 401)");
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    expect(JSON.stringify(r)).not.toContain("supersecret");
    const r403 = await createSonarClient(
      cfg({ fetch: fakeFetch({ ...routes, "/api/project_analyses/search": () => ({ status: 403 }) }).fetch }),
    ).lookup({ sha: SHA });
    expect(r403.detail).toBe("SonarQube rejected the token (HTTP 403)");
  });

  it("scrubs the token from network error details", async () => {
    const routes = happyRoutes({});
    routes["/api/project_analyses/search"] = () => ({ throws: new Error(`connect failed with ${TOKEN}`) });
    const r = await createSonarClient(cfg({ fetch: fakeFetch(routes).fetch, maxRetries: 0 })).lookup({ sha: SHA });
    expect(r.status).toBe("unavailable");
    expect(JSON.stringify(r)).not.toContain("supersecret");
  });

  it("maps 404 to unavailable (project not found)", async () => {
    const routes = happyRoutes({});
    routes["/api/project_analyses/search"] = () => ({ status: 404 });
    const r = await createSonarClient(cfg({ fetch: fakeFetch(routes).fetch })).lookup({ sha: SHA });
    expect(r.status).toBe("unavailable");
    expect(r.detail).toBe("project not found");
  });

  it("retries 5xx and succeeds once the server recovers", async () => {
    let n = 0;
    const sleeps: number[] = [];
    const routes = happyRoutes({ gate: "OK" });
    routes["/api/project_analyses/search"] = () => (++n <= 2 ? { status: 503 } : { body: { analyses: [analysis("AN1", SHA)] } });
    const f = fakeFetch(routes);
    const r = await createSonarClient(cfg({ fetch: f.fetch, sleep: async (ms) => void sleeps.push(ms) })).lookup({ sha: SHA });
    expect(r.status).toBe("passed");
    expect(f.calls.filter((c) => c.path === "/api/project_analyses/search")).toHaveLength(3);
    expect(sleeps).toHaveLength(2);
    expect(sleeps[1]).toBeGreaterThan(sleeps[0] ?? 0);
  });

  it("returns unavailable after retries on persistent 5xx and on network errors", async () => {
    const routes = happyRoutes({});
    routes["/api/project_analyses/search"] = () => ({ status: 502 });
    const f = fakeFetch(routes);
    const r = await createSonarClient(cfg({ fetch: f.fetch, maxRetries: 2 })).lookup({ sha: SHA });
    expect(r.status).toBe("unavailable");
    expect(r.detail).toContain("HTTP 502");
    expect(f.calls).toHaveLength(3);

    const net = fakeFetch({ "/api/project_analyses/search": () => ({ throws: new TypeError("fetch failed") }) });
    const n = await createSonarClient(cfg({ fetch: net.fetch })).lookup({ sha: SHA });
    expect(n.status).toBe("unavailable");
    expect(n.detail).toContain("network error");
    expect(net.calls).toHaveLength(4);
  });

  it("maps malformed JSON and unexpected payloads to unavailable", async () => {
    const routes = happyRoutes({});
    routes["/api/project_analyses/search"] = () => ({ raw: "<html>oops" });
    const r = await createSonarClient(cfg({ fetch: fakeFetch(routes).fetch })).lookup({ sha: SHA });
    expect(r.status).toBe("unavailable");
    expect(r.detail).toContain("malformed");
    const gate = happyRoutes({});
    gate["/api/qualitygates/project_status"] = () => ({ body: { projectStatus: { status: "SURPRISE" } } });
    expect((await createSonarClient(cfg({ fetch: fakeFetch(gate).fetch })).lookup({ sha: SHA })).status).toBe("unavailable");
  });

  it("keeps the gate result when only the issue list fails", async () => {
    const routes = happyRoutes({ gate: "ERROR" });
    routes["/api/issues/search"] = () => ({ status: 404 });
    const r = await createSonarClient(cfg({ fetch: fakeFetch(routes).fetch })).lookup({ sha: SHA });
    expect(r.status).toBe("failed");
    expect(r.issues).toEqual([]);
    expect(r.detail).toContain("issue list unavailable");
  });
});

describe("waiting and resuming", () => {
  it("polls pending then passed with exponential backoff and removes the target from the store", async () => {
    const store = createMemoryPendingStore();
    let n = 0;
    const routes = happyRoutes({ gate: "OK" });
    routes["/api/project_analyses/search"] = () => ({ body: { analyses: ++n < 3 ? [] : [analysis("AN1", SHA)] } });
    const sleeps: number[] = [];
    const client = createSonarClient(cfg({ fetch: fakeFetch(routes).fetch, store, sleep: async (ms) => void sleeps.push(ms) }));
    const r = await client.waitForGate({ sha: SHA, branch: "b" }, { baseDelayMs: 100, maxDelayMs: 150 });
    expect(r.status).toBe("passed");
    expect(sleeps).toEqual([100, 150]);
    expect(await store.list()).toEqual([]);
  });

  it("stops after maxPolls and keeps the pending target saved", async () => {
    const store = createMemoryPendingStore();
    const routes = happyRoutes({});
    routes["/api/project_analyses/search"] = () => ({ body: { analyses: [] } });
    const f = fakeFetch(routes);
    const sleeps: number[] = [];
    const client = createSonarClient(cfg({ fetch: f.fetch, store, sleep: async (ms) => void sleeps.push(ms) }));
    const r = await client.waitForGate({ sha: SHA }, { maxPolls: 3 });
    expect(r.status).toBe("pending");
    expect(f.calls).toHaveLength(3);
    expect(sleeps).toEqual([5000, 10000]);
    expect((await store.list()).map((t) => t.sha)).toEqual([SHA]);
  });

  it("uses six polls and a 60 s cap by default", async () => {
    const routes = happyRoutes({});
    routes["/api/project_analyses/search"] = () => ({ body: { analyses: [] } });
    const f = fakeFetch(routes);
    const sleeps: number[] = [];
    await createSonarClient(cfg({ fetch: f.fetch, sleep: async (ms) => void sleeps.push(ms) })).waitForGate({ sha: SHA });
    expect(f.calls).toHaveLength(6);
    expect(sleeps).toEqual([5000, 10000, 20000, 40000, 60000]);
  });

  it("resumes pending targets after a restart using the same file store", async () => {
    const file = path.join(tmp(), "state", "pending.json");
    const routes = happyRoutes({ gate: "OK" });
    let pullRequests: unknown[] = [];
    routes["/api/project_pull_requests/list"] = () => ({ body: { pullRequests } });
    const f = fakeFetch(routes);

    const first = createSonarClient(cfg({ fetch: f.fetch, store: createFilePendingStore(file) }));
    expect((await first.waitForGate({ sha: SHA, pullRequest: "9" }, { maxPolls: 1 })).status).toBe("pending");

    // "restart": a new client and a new store instance over the same file; the analysis has since finished.
    pullRequests = [pullRequest("9", SHA)];
    const store2 = createFilePendingStore(file);
    expect(await store2.list()).toEqual([{ sha: SHA, branch: null, pullRequest: "9", ceTaskId: null }]);
    const second = createSonarClient(cfg({ fetch: f.fetch, store: store2 }));
    const results = await second.resumePending();
    expect(results.map((r) => r.status)).toEqual(["passed"]);
    expect(results[0]?.pullRequest).toBe("9");
    expect(await createFilePendingStore(file).list()).toEqual([]);
  });
});

describe("pull request gates", () => {
  const LIST = "/api/project_pull_requests/list";
  /** Answers each list request with the next entry; the last one repeats. */
  const listing = (...answers: unknown[][]): Route => {
    let at = 0;
    return () => ({ body: { pullRequests: answers[Math.min(at++, answers.length - 1)] } });
  };
  const target = { sha: SHA, pullRequest: "12" };

  it("reads a public project without a token and sends no Authorization header", async () => {
    const f = fakeFetch(happyRoutes({ gate: "OK" }));
    const r = await createSonarClient(cfg({ fetch: f.fetch, token: null })).lookup(target);
    expect(r).toMatchObject({ status: "passed", revision: SHA, pullRequest: "12", analysisId: null });
    expect(f.calls.length).toBeGreaterThan(0);
    expect(f.calls.every((c) => c.auth === null)).toBe(true);
  });

  it.each([401, 403, 404])("a private project answers HTTP %i without a token: unavailable, and no more polls", async (status) => {
    const f = fakeFetch({ [LIST]: () => ({ status }) });
    const r = await createSonarClient(cfg({ fetch: f.fetch, token: null })).waitForGate(target, { maxPolls: 5 });
    expect(r.status).toBe("unavailable");
    expect(r.detail).not.toContain("rejected the token");
    expect(f.calls).toHaveLength(1);
  });

  it("waits for the first analysis, then reports the gate", async () => {
    const running = { ...pullRequest("12", SHA), status: {} };
    const routes = { ...happyRoutes({ gate: "OK" }), [LIST]: listing([], [pullRequest("3", SHA)], [running], [pullRequest("12", SHA)]) };
    const slept: number[] = [];
    const sleep = async (ms: number): Promise<void> => void slept.push(ms);
    const client = createSonarClient(cfg({ fetch: fakeFetch(routes).fetch, sleep }));
    const r = await client.waitForGate(target, { maxPolls: 9, baseDelayMs: 100, maxDelayMs: 100 });
    expect(r.status).toBe("passed");
    expect(slept).toEqual([100, 100, 100]);
  });

  it("an absent analysis is pending at the end of the wait", async () => {
    const client = createSonarClient(cfg({ fetch: fakeFetch({ [LIST]: listing([]) }).fetch }));
    expect(await client.waitForGate(target, { maxPolls: 3 })).toMatchObject({ status: "pending", revision: SHA });
  });

  it("waits past the analysis of an earlier commit and never accepts it", async () => {
    const old = [pullRequest("12", OTHER_SHA)];
    const f = fakeFetch({ ...happyRoutes({ gate: "OK" }), [LIST]: listing(old, old, [pullRequest("12", SHA)]) });
    expect((await createSonarClient(cfg({ fetch: f.fetch })).waitForGate(target, { maxPolls: 5 })).status).toBe("passed");

    const never = fakeFetch({ ...happyRoutes({ gate: "OK" }), [LIST]: listing(old) });
    const r = await createSonarClient(cfg({ fetch: never.fetch })).waitForGate(target, { maxPolls: 3 });
    expect(r.status).toBe("stale");
    expect(r.detail).toContain(OTHER_SHA.slice(0, 8));
    expect(never.calls.map((c) => c.path)).toEqual([LIST, LIST, LIST]);
  });

  it("does not use a gate that a newer analysis replaced during the read", async () => {
    for (const next of [pullRequest("12", OTHER_SHA), pullRequest("12", SHA, "2026-12-21T11:30:00+0000")]) {
      const f = fakeFetch({ ...happyRoutes({ gate: "OK" }), [LIST]: listing([pullRequest("12", SHA)], [next]) });
      expect((await createSonarClient(cfg({ fetch: f.fetch })).lookup(target)).status).toBe("pending");
    }
  });

  it("a failed gate carries its conditions and issues", async () => {
    const f = fakeFetch(
      happyRoutes({
        gate: "ERROR",
        conditions: [{ metricKey: "new_coverage", status: "ERROR", actualValue: "61.0", errorThreshold: "80" }],
        issues: [{ rule: "typescript:S1854", severity: "MAJOR", message: "Unused", component: `${KEY}:src/a.ts`, line: 3 }],
      }),
    );
    const r = await createSonarClient(cfg({ fetch: f.fetch })).waitForGate(target);
    expect(r.status).toBe("failed");
    expect(gateFeedback(r)).toMatch(/new_coverage: actual 61.0 vs threshold 80[\s\S]*S1854 MAJOR at src\/a.ts:3/);
  });

  it("polls through an outage and a rate limit", async () => {
    let calls = 0;
    const ok = happyRoutes({ gate: "OK" });
    const list: Route = (url) => (++calls <= 2 ? { status: calls === 1 ? 429 : 503 } : (ok[LIST]?.(url) ?? {}));
    const client = createSonarClient(cfg({ fetch: fakeFetch({ ...ok, [LIST]: list }).fetch, maxRetries: 0 }));
    expect((await client.waitForGate(target, { maxPolls: 5 })).status).toBe("passed");
    expect(calls).toBe(4);
  });

  it("an unexpected payload is unavailable", async () => {
    const client = createSonarClient(cfg({ fetch: fakeFetch({ [LIST]: () => ({ body: {} }) }).fetch }));
    expect((await client.waitForGate(target, { maxPolls: 3 })).status).toBe("unavailable");
  });
});

describe("file pending store", () => {
  it("is keyed by sha, ignores corrupt files and removes entries", async () => {
    const dir = tmp();
    const file = path.join(dir, "p.json");
    const store = createFilePendingStore(file);
    expect(await store.list()).toEqual([]);
    await store.put({ sha: SHA, branch: "a" });
    await store.put({ sha: SHA, branch: "b" });
    await store.put({ sha: OTHER_SHA });
    expect((await store.list()).map((t) => [t.sha, t.branch])).toEqual([
      [SHA, "b"],
      [OTHER_SHA, null],
    ]);
    await store.remove(SHA);
    expect((await store.list()).map((t) => t.sha)).toEqual([OTHER_SHA]);
    const { writeFileSync } = await import("node:fs");
    writeFileSync(file, "{not json");
    expect(await store.list()).toEqual([]);
  });
});

describe("loopback test double", () => {
  let server: Server | undefined;
  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  it("works over real HTTP with the global fetch", async () => {
    const seen: Array<{ method: string; url: string; auth: string | undefined }> = [];
    server = createServer((req, res) => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization });
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const json = (body: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (url.pathname === "/api/project_analyses/search") return json({ analyses: [analysis("AN9", SHA)] });
      if (url.pathname === "/api/qualitygates/project_status") {
        return json({
          projectStatus: {
            status: "ERROR",
            conditions: [{ metricKey: "new_bugs", status: "ERROR", actualValue: "2", errorThreshold: "0" }],
          },
        });
      }
      if (url.pathname === "/api/issues/search") {
        return json({ issues: [{ rule: "ts:S1", severity: "BLOCKER", message: "bad", component: `${KEY}:src/x.ts`, line: 4 }] });
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const client = createSonarClient(cfg({ hostUrl: `http://127.0.0.1:${port}`, fetch: globalThis.fetch }));
    const r = await client.lookup({ sha: SHA, branch: "main" });
    expect(r.status).toBe("failed");
    expect(r.conditions).toEqual([{ metric: "new_bugs", status: "ERROR", actual: "2", threshold: "0" }]);
    expect(r.issues[0]).toMatchObject({ rule: "ts:S1", file: "src/x.ts", line: 4 });
    expect(r.url).toBe(`http://127.0.0.1:${port}/dashboard?id=${KEY}&branch=main`);
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(seen.every((s) => s.method === "GET" && s.auth === `Bearer ${TOKEN}`)).toBe(true);
    expect(JSON.stringify(r)).not.toContain("supersecret");
  });
});
