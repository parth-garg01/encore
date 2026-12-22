// FIXTURE: development/test only, never qualifying.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Candidate, Capability, CaseRecord, EventRecord, Finding, Observation, ReportRecord, RunRecord } from "@encore/contracts";
import type { ApiEventsResponse, ApiFindingResponse, ApiRunResponse, ApiRunsResponse } from "@encore/contracts";
import { openRunStore } from "@encore/state";
import { startRun } from "../src/index.ts";
import { startApiServer } from "../src/http.ts";
import type { ApiServer } from "../src/http.ts";
import { makeHarness } from "./helpers/harness.ts";

let tmp = "";
let runsRoot = "";
let runId = "";
let runDir = "";
let bareRunId = "";
let api: ApiServer;
let port = 0;
let total = 0;

async function fixtureRun(report: boolean): Promise<{ runId: string; runDir: string }> {
  const { deps } = makeHarness({ report });
  const result = await startRun({ profile: "smoke", seed: 42, deps, runsRoot, env: {} });
  result.store.close();
  return result;
}

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "encore-http-"));
  runsRoot = join(tmp, "runs");
  ({ runId: bareRunId } = await fixtureRun(false));
  // Run IDs sort by creation second; make sure the second run is the newer one.
  await new Promise((done) => setTimeout(done, 1100));
  ({ runId, runDir } = await fixtureRun(true));
  const webDist = join(tmp, "dist");
  mkdirSync(join(webDist, "assets"), { recursive: true });
  writeFileSync(join(webDist, "index.html"), "<!doctype html><title>dashboard</title>");
  writeFileSync(join(webDist, "assets", "app.js"), "export {};\n");
  api = await startApiServer({ runsRoot, webDist, port: 0, pollMs: 20 });
  port = (api.server.address() as AddressInfo).port;
  const store = openRunStore(runDir, { readOnly: true });
  total = store.events.lastSeq();
  store.close();
}, 60_000);

afterAll(async () => {
  await api?.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function get<T>(path: string): Promise<{ status: number; body: T; headers: Headers }> {
  const res = await fetch(new URL(path, api.url));
  return { status: res.status, body: (await res.json()) as T, headers: res.headers };
}

/** A request whose path is sent exactly as written (fetch would normalise ".."). */
function raw(
  path: string,
  opts: { method?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: string; headers: IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: opts.method ?? "GET", headers: opts.headers ?? {} }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.on("error", reject);
    req.end();
  });
}

/** Read `count` server-sent events and disconnect. */
async function readSse(query: string, count: number, headers: Record<string, string> = {}): Promise<EventRecord[]> {
  const abort = new AbortController();
  const res = await fetch(new URL(`api/runs/${runId}/stream${query}`, api.url), { headers, signal: abort.signal });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  const reader = res.body?.getReader();
  if (!reader) throw new Error("no body");
  const decoder = new TextDecoder();
  const events: EventRecord[] = [];
  let buffer = "";
  while (events.length < count) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (block.startsWith(":")) continue;
      const match = /^id: (\d+)\ndata: (.*)$/.exec(block);
      if (!match) throw new Error(`unexpected SSE block ${block}`);
      const event = EventRecord.parse(JSON.parse(match[2] ?? ""));
      expect(event.seq).toBe(Number(match[1]));
      events.push(event);
    }
  }
  abort.abort();
  return events.slice(0, count);
}

const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe("HTTP API", () => {
  it("listens on loopback only", () => {
    expect((api.server.address() as AddressInfo).address).toBe("127.0.0.1");
    expect(api.url).toBe(`http://127.0.0.1:${port}/`);
  });

  it("lists runs newest first", async () => {
    const { status, body, headers } = await get<ApiRunsResponse>("api/runs");
    expect(status).toBe(200);
    expect(headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(headers.get("cache-control")).toBe("no-store");
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(body.runs.map((r) => RunRecord.parse(r).runId)).toEqual([runId, bareRunId]);
  });

  it("returns a run, a finding and the report in the contract shapes", async () => {
    const run = (await get<ApiRunResponse>(`api/runs/${runId}`)).body;
    expect(RunRecord.parse(run.run).status).toBe("completed");
    expect(run.cases.map((c) => CaseRecord.parse(c))).toHaveLength(3);
    expect(run.findings.map((f) => Finding.parse(f)).length).toBeGreaterThan(0);
    expect(run.candidates.map((c) => Candidate.parse(c)).length).toBeGreaterThan(0);
    expect(run.capabilities.map((c) => Capability.parse(c)).length).toBeGreaterThan(0);
    expect(run.lastSeq).toBe(total);

    const findingId = run.findings[0]?.findingId ?? "";
    const finding = (await get<ApiFindingResponse>(`api/runs/${runId}/findings/${findingId}`)).body;
    expect(Finding.parse(finding.finding).findingId).toBe(findingId);
    expect(finding.observations.map((o) => Observation.parse(o)).length).toBeGreaterThan(0);
    expect(finding.observations.every((o) => finding.finding.reproductionCaseIds.includes(o.caseId))).toBe(true);
    expect(finding.candidates.every((c) => c.findingId === findingId)).toBe(true);
    const seqs = finding.timeline.map((e) => EventRecord.parse(e).seq);
    expect(seqs.length).toBeGreaterThan(0);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(finding.timeline.some((e) => e.findingId === findingId)).toBe(true);

    const report = await get<ReportRecord>(`api/runs/${runId}/report`);
    expect(report.status).toBe(200);
    expect(ReportRecord.parse(report.body).runId).toBe(runId);
  });

  it("answers 400 for bad IDs and 404 for unknown things", async () => {
    const status = async (path: string): Promise<number> => (await raw(path)).status;
    expect(await status("/api/runs/notarun")).toBe(400);
    expect(await status("/api/runs/..%2F..")).toBe(400);
    expect(await status(`/api/runs/${runId}/findings/nope`)).toBe(400);
    expect(await status(`/api/runs/${runId}/events?after=-1`)).toBe(400);
    expect(await status(`/api/runs/${runId}/stream?after=x`)).toBe(400);
    expect(await status(`/api/runs/${runId}/artifacts/%E0%A4%A`)).toBe(400);
    expect(await status("/api/runs/run_unknown_0000")).toBe(404);
    expect(await status("/api/runs/run_unknown_0000/stream")).toBe(404);
    expect(await status(`/api/runs/${runId}/findings/fnd_unknown_0000`)).toBe(404);
    expect(await status(`/api/runs/${bareRunId}/report`)).toBe(404);
    expect(await status(`/api/runs/${runId}/nothing`)).toBe(404);
    expect(await status(`/api/runs/${runId}/artifacts/missing.txt`)).toBe(404);
    expect(await status("/api/other")).toBe(404);
  });

  it("is read-only and refuses foreign host names", async () => {
    const post = await raw(`/api/runs/${runId}`, { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.allow).toBe("GET, HEAD");
    expect((await raw("/api/runs", { method: "DELETE" })).status).toBe(405);
    const head = await raw("/api/runs", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.body).toBe("");
    expect((await raw("/api/runs", { headers: { host: "attacker.example" } })).status).toBe(403);
    expect((await raw("/api/runs", { headers: { host: `localhost:${port}` } })).status).toBe(200);
  });

  it("serves artifacts as plain text and keeps them inside the run directory", async () => {
    mkdirSync(join(runDir, "notes"), { recursive: true });
    writeFileSync(join(runDir, "notes", "markup.html"), "<script>alert(1)</script>\u0007\n");
    const markup = await raw(`/api/runs/${runId}/artifacts/notes/markup.html`);
    expect(markup.status).toBe(200);
    expect(markup.headers["content-type"]).toBe("text/plain; charset=utf-8");
    expect(markup.headers["x-content-type-options"]).toBe("nosniff");
    expect(markup.body).toBe("<script>alert(1)</script>\n");

    writeFileSync(join(runDir, "notes", "big.log"), "x ".repeat(600_000));
    const big = await raw(`/api/runs/${runId}/artifacts/notes/big.log`);
    expect(big.body.length).toBeLessThan(1_000_100);
    expect(big.body.endsWith("[truncated]")).toBe(true);

    const outside = join(tmp, "outside.txt");
    writeFileSync(outside, "outside the run\n");
    symlinkSync(outside, join(runDir, "notes", "leak.txt"));
    symlinkSync(tmp, join(runDir, "notes", "up"));
    for (const path of [
      "..%2F..%2Fetc%2Fpasswd",
      "../../outside.txt",
      "%2Fetc%2Fpasswd",
      "notes/leak.txt",
      "notes/up/outside.txt",
      `..%2F${bareRunId}%2Fmanifest.json`,
    ]) {
      const res = await raw(`/api/runs/${runId}/artifacts/${path}`);
      expect([403, 404], path).toContain(res.status);
      expect(res.body, path).not.toContain("outside the run\n");
    }
    expect((await raw(`/api/runs/${runId}/artifacts/notes`)).status).toBe(404);
  });

  it("pages events with nextAfter", async () => {
    const page = async (after: number): Promise<ApiEventsResponse> =>
      (await get<ApiEventsResponse>(`api/runs/${runId}/events?after=${after}`)).body;
    const all = await page(0);
    expect(all.events.map((e) => EventRecord.parse(e).seq)).toEqual(range(1, total));
    expect(all.nextAfter).toBe(total);
    expect((await page(5)).events.map((e) => e.seq)).toEqual(range(6, total));
    expect(await page(total)).toEqual({ events: [], nextAfter: total });
  });

  it("streams events and resumes from Last-Event-ID or after without gaps or duplicates", async () => {
    const first = await readSse("?after=0", 5);
    expect(first.map((e) => e.seq)).toEqual(range(1, 5));
    const rest = await readSse("?after=0", total - 5, { "Last-Event-ID": "5" });
    expect([...first, ...rest].map((e) => e.seq)).toEqual(range(1, total));
    // The larger of the two positions wins.
    expect((await readSse("?after=8", 2, { "Last-Event-ID": "3" })).map((e) => e.seq)).toEqual([9, 10]);
    expect((await readSse("?after=3", 2, { "Last-Event-ID": "8" })).map((e) => e.seq)).toEqual([9, 10]);
  });

  it("delivers events appended while a client is connected", async () => {
    const pending = readSse(`?after=${total - 1}`, 2);
    const store = openRunStore(runDir);
    store.lease.acquire({ owner: "http-test" });
    await new Promise((done) => setTimeout(done, 60));
    store.events.append({ actor: "controller", action: "test.live", status: "info", correlationId: runId });
    store.lease.release();
    store.close();
    const events = await pending;
    expect(events.map((e) => e.seq)).toEqual([total, total + 1]);
    expect(events[1]?.action).toBe("test.live");
    total += 1;
  });

  it("serves the built dashboard with an index.html fallback", async () => {
    for (const path of ["/", "/runs/anything"]) {
      const res = await raw(path);
      expect(res.status, path).toBe(200);
      expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(res.headers["content-security-policy"]).toBe("default-src 'self'");
      expect(res.body).toContain("dashboard");
    }
    expect((await raw("/assets/app.js")).headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect((await raw("/..%2Foutside.txt")).status).toBe(403);
  });
});
