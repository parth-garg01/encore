/**
 * DEVELOPMENT FIXTURE ONLY. A loopback HTTP server that serves the frozen Encore dashboard API
 * from synthetic fixture data, plus the built dashboard and a few test-control endpoints.
 *
 *   node apps/web/dev/fixture-server.ts --port 17020 [--host 127.0.0.1] [--dist apps/web/dist] [--mode fixture|empty]
 */
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FindingId, RunId } from "@encore/contracts";
import type { EventRecord } from "@encore/contracts";
import { createFixtureState } from "./fixture-data.ts";

export interface FixtureServerOptions {
  port: number;
  host?: string;
  dist?: string;
  mode?: "fixture" | "empty";
}

export interface RunningFixtureServer {
  server: Server;
  port: number;
  close(): Promise<void>;
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const PAGE_SIZE = 200;
const HEARTBEAT_MS = 15_000;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DIST = path.resolve(HERE, "../dist");

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(text);
}

const sendError = (res: ServerResponse, status: number, error: string): void => sendJson(res, status, { error });

async function readBody(req: IncomingMessage, limit = 4096): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > limit) throw new Error("body too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseAfter(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === "") return 0;
  if (!/^\d{1,12}$/.test(raw)) return null;
  return Number(raw);
}

export function startFixtureServer(options: FixtureServerOptions): Promise<RunningFixtureServer> {
  const host = options.host ?? "127.0.0.1";
  if (host !== "127.0.0.1") return Promise.reject(new Error("the fixture server binds to 127.0.0.1 only"));
  const mode = options.mode ?? "fixture";
  const dist = path.resolve(options.dist ?? DEFAULT_DIST);
  const state = createFixtureState();
  let sseEnabled = true;

  interface StreamClient {
    res: ServerResponse;
    runId: string;
  }
  const clients = new Set<StreamClient>();
  const sockets = new Set<Socket>();

  const writeEvent = (res: ServerResponse, e: EventRecord): void => {
    res.write(`id: ${e.seq}\nevent: message\ndata: ${JSON.stringify(e)}\n\n`);
  };

  const heartbeat = setInterval(() => {
    for (const c of clients) c.res.write(": heartbeat\n\n");
  }, HEARTBEAT_MS);
  heartbeat.unref();

  const dropAll = (): number => {
    const n = clients.size;
    for (const c of clients) c.res.destroy();
    clients.clear();
    return n;
  };

  // ---- API ---------------------------------------------------------------

  const visibleRuns = () => (mode === "empty" ? [] : state.runs);
  const knownRun = (id: string): boolean => mode !== "empty" && state.hasRun(id);

  function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): void {
    if (req.method !== "GET" && req.method !== "HEAD") return sendError(res, 405, "method not allowed");
    const segs = url.pathname
      .split("/")
      .filter((s, i) => s !== "" || i === 0)
      .slice(1); // drop leading ""
    // segs: ["api", "runs", ...]
    if (segs[0] !== "api" || segs[1] !== "runs") return sendError(res, 404, "not found");
    if (segs.length === 2) return sendJson(res, 200, { runs: visibleRuns() });

    const runId = segs[2] ?? "";
    if (!RunId.safeParse(runId).success) return sendError(res, 400, "invalid run id");
    if (!knownRun(runId)) return sendError(res, 404, "unknown run");
    const rest = segs.slice(3);

    if (rest.length === 0) {
      const detail = state.runDetail(runId);
      return detail ? sendJson(res, 200, detail) : sendError(res, 404, "unknown run");
    }

    if (rest[0] === "events" && rest.length === 1) {
      const after = parseAfter(url.searchParams.get("after"));
      if (after === null) return sendError(res, 400, "invalid after");
      const page = state
        .eventsOf(runId)
        .filter((e) => e.seq > after)
        .slice(0, PAGE_SIZE);
      return sendJson(res, 200, { events: page, nextAfter: page.length ? (page[page.length - 1]?.seq ?? after) : after });
    }

    if (rest[0] === "stream" && rest.length === 1) {
      if (!sseEnabled) return sendError(res, 503, "stream disabled");
      const header = req.headers["last-event-id"];
      const raw = url.searchParams.get("after") ?? (typeof header === "string" ? header : null);
      const after = parseAfter(raw);
      if (after === null) return sendError(res, 400, "invalid after");
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Content-Type-Options": "nosniff",
      });
      res.write(": connected\n\n");
      for (const e of state.eventsOf(runId)) if (e.seq > after) writeEvent(res, e);
      const client: StreamClient = { res, runId };
      clients.add(client);
      res.on("close", () => clients.delete(client));
      return;
    }

    if (rest[0] === "findings" && rest.length === 2) {
      const findingId = rest[1] ?? "";
      if (!FindingId.safeParse(findingId).success) return sendError(res, 400, "invalid finding id");
      const body = state.finding(runId, findingId);
      return body ? sendJson(res, 200, body) : sendError(res, 404, "unknown finding");
    }

    if (rest[0] === "report" && rest.length === 1) {
      const report = state.report(runId);
      return report ? sendJson(res, 200, report) : sendError(res, 404, "no report");
    }

    if (rest[0] === "artifacts" && rest.length >= 2) {
      let rel: string;
      try {
        rel = rest.slice(1).map(decodeURIComponent).join("/");
      } catch {
        return sendError(res, 404, "unknown artifact");
      }
      if (
        rel === "" ||
        rel.startsWith("/") ||
        rel.includes("\\") ||
        rel.includes("\0") ||
        rel.split("/").some((p) => p === ".." || p === "." || p === "")
      ) {
        return sendError(res, 404, "unknown artifact");
      }
      const text = state.artifact(runId, rel);
      if (text === null) return sendError(res, 404, "unknown artifact");
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      });
      res.end(text);
      return;
    }

    return sendError(res, 404, "not found");
  }

  // ---- Test-control endpoints --------------------------------------------

  async function handleControl(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (req.method !== "POST") return sendError(res, 405, "method not allowed");
    if (!LOOPBACK.has(req.socket.remoteAddress ?? "")) return sendError(res, 403, "loopback only");
    let body: Record<string, unknown> = {};
    try {
      const text = await readBody(req);
      if (text.trim() !== "") {
        const parsed: unknown = JSON.parse(text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
        else return sendError(res, 400, "body must be a JSON object");
      }
    } catch {
      return sendError(res, 400, "invalid JSON body");
    }

    switch (url.pathname) {
      case "/__fixture/append": {
        const pick = (k: string): string | undefined => (typeof body[k] === "string" ? (body[k] as string) : undefined);
        const rawDetail = body["detail"];
        let detail: Record<string, string> | undefined;
        if (rawDetail !== undefined) {
          if (!rawDetail || typeof rawDetail !== "object" || Array.isArray(rawDetail))
            return sendError(res, 400, "detail must be an object");
          const entries = Object.entries(rawDetail as Record<string, unknown>);
          if (entries.some(([, v]) => typeof v !== "string")) return sendError(res, 400, "detail values must be strings");
          detail = Object.fromEntries(entries as [string, string][]);
        }
        let event: EventRecord;
        try {
          event = state.append({ action: pick("action"), actor: pick("actor"), status: pick("status"), detail });
        } catch (err) {
          return sendError(res, 400, err instanceof Error ? err.message : "invalid event");
        }
        for (const c of clients) if (c.runId === event.runId) writeEvent(c.res, event);
        return sendJson(res, 200, { event });
      }
      case "/__fixture/drop":
        return sendJson(res, 200, { dropped: dropAll() });
      case "/__fixture/sse": {
        if (typeof body["enabled"] !== "boolean") return sendError(res, 400, "enabled must be a boolean");
        sseEnabled = body["enabled"];
        if (!sseEnabled) dropAll();
        return sendJson(res, 200, { enabled: sseEnabled });
      }
      case "/__fixture/reset":
        state.reset();
        sseEnabled = true;
        dropAll();
        return sendJson(res, 200, { reset: true });
      default:
        return sendError(res, 404, "not found");
    }
  }

  // ---- Static files --------------------------------------------------------

  function serveStatic(req: IncomingMessage, res: ServerResponse, url: URL): void {
    if (req.method !== "GET" && req.method !== "HEAD") return sendError(res, 405, "method not allowed");
    let rel: string;
    try {
      rel = decodeURIComponent(url.pathname);
    } catch {
      return sendError(res, 400, "bad path");
    }
    if (rel.includes("\0") || rel.includes("\\") || rel.split("/").some((p) => p === "..")) return sendError(res, 400, "bad path");
    let file = path.resolve(dist, `.${rel}`);
    if (file !== dist && !file.startsWith(dist + path.sep)) return sendError(res, 400, "bad path");
    const isFile = (p: string): boolean => existsSync(p) && statSync(p).isFile();
    if (!isFile(file)) {
      const index = path.join(dist, "index.html");
      // SPA fallback only for route-like paths; a missing asset stays a 404.
      if (path.extname(rel) !== "" || !isFile(index)) return sendError(res, 404, "not found");
      file = index;
    }
    const type = CONTENT_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": type,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": file.endsWith("index.html") ? "no-cache" : "public, max-age=300",
    });
    if (req.method === "HEAD") res.end();
    else res.end(readFileSync(file));
  }

  // ---- Server -----------------------------------------------------------

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    try {
      if (url.pathname.startsWith("/__fixture/")) {
        handleControl(req, res, url).catch(() => {
          if (!res.headersSent) sendError(res, 500, "internal error");
        });
      } else if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
        handleApi(req, res, url);
      } else {
        serveStatic(req, res, url);
      }
    } catch {
      if (!res.headersSent) sendError(res, 500, "internal error");
      else res.destroy();
    }
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, host, () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : options.port;
      resolve({
        server,
        port,
        close: () =>
          new Promise<void>((done) => {
            clearInterval(heartbeat);
            dropAll();
            server.close(() => done());
            for (const s of sockets) s.destroy();
          }),
      });
    });
  });
}

function parseArgs(argv: string[]): FixtureServerOptions {
  const opts: FixtureServerOptions = { port: 17020 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = argv[i + 1];
    switch (arg) {
      case "--port": {
        if (value === undefined || !/^\d{1,5}$/.test(value)) throw new Error("--port needs a number");
        opts.port = Number(value);
        i++;
        break;
      }
      case "--host":
        if (value === undefined) throw new Error("--host needs a value");
        opts.host = value;
        i++;
        break;
      case "--dist":
        if (value === undefined) throw new Error("--dist needs a value");
        opts.dist = path.resolve(process.cwd(), value);
        i++;
        break;
      case "--mode":
        if (value !== "fixture" && value !== "empty") throw new Error("--mode must be fixture or empty");
        opts.mode = value;
        i++;
        break;
      default:
        throw new Error(`unknown argument: ${String(arg)}`);
    }
  }
  return opts;
}

async function main(): Promise<void> {
  let opts: FixtureServerOptions;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
  const running = await startFixtureServer(opts);
  console.log(`fixture server listening on http://127.0.0.1:${running.port}`);
  const stop = (): void => {
    void running.close().then(() => process.exit(0));
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
