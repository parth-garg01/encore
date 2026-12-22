// Read-only HTTP API and dashboard server (docs/architecture.md, "HTTP API"). Loopback only.
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, resolve, sep } from "node:path";
import { FindingId, RunId, plainText } from "@encore/contracts";
import type { ApiEventsResponse, ApiFindingResponse, ApiRunsResponse, RunRecord } from "@encore/contracts";
import { listRunDirs, openRunStore } from "@encore/state";
import type { RunStore } from "@encore/state";
import { RunNotFoundError } from "./errors.ts";
import { runExists, runView, withReadStore } from "./views.ts";

export interface ApiServerOptions {
  runsRoot: string;
  /** Built dashboard (apps/web/dist). Served for non-/api paths when it exists. */
  webDist?: string;
  /** SSE store poll interval. */
  pollMs?: number;
  /** SSE keep-alive comment interval. */
  pingMs?: number;
}

export interface ApiServer {
  server: Server;
  url: string;
  close(): Promise<void>;
}

const HOST = "127.0.0.1";
const MAX_ARTIFACT_CHARS = 1_000_000;
/** UTF-8 needs at most 4 bytes per character, so this always holds more than MAX_ARTIFACT_CHARS. */
const MAX_ARTIFACT_BYTES = 4 * MAX_ARTIFACT_CHARS + 4;

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function send(res: ServerResponse, status: number, type: string, body: string | Buffer, extra: Record<string, string> = {}): void {
  res.writeHead(status, {
    "Content-Type": type,
    "Content-Length": String(Buffer.byteLength(body)),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extra,
  });
  res.end(body);
}

function sendJson(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  send(res, status, "application/json; charset=utf-8", JSON.stringify(body), extra);
}

function decodeSegment(segment: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, "malformed URL encoding");
  }
  if (decoded.includes("\0")) throw new HttpError(400, "invalid path");
  return decoded;
}

const inside = (root: string, path: string): boolean => path.startsWith(root.endsWith(sep) ? root : root + sep);

/** Resolve `rel` below `root`: 403 when it (or a symlink on the way) leaves the root, null when there is no such file. */
function confinedFile(root: string, rel: string): string | null {
  const realRoot = realpathSync(root);
  const wanted = resolve(realRoot, rel);
  if (!inside(realRoot, wanted)) throw new HttpError(403, "path is outside the served directory");
  let real: string;
  try {
    real = realpathSync(wanted);
  } catch {
    return null;
  }
  if (!inside(realRoot, real)) throw new HttpError(403, "path is outside the served directory");
  return statSync(real).isFile() ? real : null;
}

function readHead(path: string): string {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(Math.min(statSync(path).size, MAX_ARTIFACT_BYTES));
    let filled = 0;
    while (filled < buffer.length) {
      const n = readSync(fd, buffer, filled, buffer.length - filled, filled);
      if (n === 0) break;
      filled += n;
    }
    return buffer.toString("utf8", 0, filled);
  } finally {
    closeSync(fd);
  }
}

function seqParam(value: string | null): number {
  if (value === null || value === "") return 0;
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n)) throw new HttpError(400, "after must be a non-negative integer");
  return n;
}

function listRuns(runsRoot: string): RunRecord[] {
  const runs: RunRecord[] = [];
  for (const dir of listRunDirs(runsRoot).reverse()) {
    try {
      const run = withReadStore(dir, (s) => s.runs.get());
      if (run) runs.push(run);
    } catch {
      // a run that is still being created, or an unreadable database, does not hide the others
    }
  }
  return runs;
}

function findingView(store: RunStore, findingId: string): ApiFindingResponse {
  const finding = store.findings.get(findingId);
  if (!finding) throw new HttpError(404, "finding not found");
  const candidates = store.candidates.list(findingId);
  const caseIds = new Set([finding.caseId, ...finding.reproductionCaseIds]);
  const candidateIds = new Set(candidates.map((c) => c.candidateId));
  return {
    finding,
    observations: store.observations.list().filter((o) => caseIds.has(o.caseId)),
    candidates,
    timeline: store.events
      .after(0, Number.MAX_SAFE_INTEGER)
      .filter(
        (e) =>
          e.findingId === findingId ||
          (e.caseId !== null && caseIds.has(e.caseId)) ||
          (e.candidateId !== null && candidateIds.has(e.candidateId)),
      ),
  };
}

export function createApiServer(opts: ApiServerOptions): Server {
  const pollMs = opts.pollMs ?? 500;
  const pingMs = opts.pingMs ?? 15_000;

  /** Server-sent events: everything after the client's position, then poll. `seq` is gap-free, so nothing is skipped. */
  const stream = (req: IncomingMessage, res: ServerResponse, runDir: string, after: number): void => {
    const header = req.headers["last-event-id"];
    const lastEventId = typeof header === "string" && /^\d+$/.test(header) ? Number(header) : 0;
    let last = Math.max(after, Number.isSafeInteger(lastEventId) ? lastEventId : 0);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      Connection: "keep-alive",
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    res.flushHeaders();
    const store = openRunStore(runDir, { readOnly: true });
    let blocked = false;
    const pump = (): void => {
      try {
        while (!blocked && !res.writableEnded) {
          const events = store.events.after(last, 200);
          if (events.length === 0) return;
          let chunk = "";
          for (const e of events) chunk += `id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`;
          last = events.at(-1)?.seq ?? last;
          if (!res.write(chunk)) {
            blocked = true;
            res.once("drain", () => {
              blocked = false;
              pump();
            });
          }
        }
      } catch {
        // The client reconnects with Last-Event-ID and continues where it stopped.
        res.destroy();
      }
    };
    const poll = setInterval(pump, pollMs);
    const ping = setInterval(() => void res.write(": ping\n\n"), pingMs);
    res.on("close", () => {
      clearInterval(poll);
      clearInterval(ping);
      store.close();
    });
    pump();
  };

  const api = (req: IncomingMessage, res: ServerResponse, parts: string[], query: URLSearchParams): void => {
    // parts: ["api", "runs", runId?, resource?, ...]
    if (parts[1] !== "runs") throw new HttpError(404, "not found");
    if (parts.length === 2) {
      const body: ApiRunsResponse = { runs: listRuns(opts.runsRoot) };
      return sendJson(res, 200, body);
    }
    const runId = decodeSegment(parts[2] ?? "");
    if (!RunId.safeParse(runId).success) throw new HttpError(400, "invalid run id");
    const runDir = join(opts.runsRoot, runId);
    if (!runExists(runDir)) throw new HttpError(404, "run not found");
    const resource = parts[3];

    if (resource === "artifacts") {
      const rel = parts.slice(4).map(decodeSegment).join("/");
      const file = rel === "" ? null : confinedFile(runDir, rel);
      if (file === null) throw new HttpError(404, "artifact not found");
      return send(res, 200, "text/plain; charset=utf-8", plainText(readHead(file), MAX_ARTIFACT_CHARS));
    }
    if (resource === "findings" && parts.length === 5) {
      const findingId = decodeSegment(parts[4] ?? "");
      if (!FindingId.safeParse(findingId).success) throw new HttpError(400, "invalid finding id");
      return sendJson(
        res,
        200,
        withReadStore(runDir, (s) => findingView(s, findingId)),
      );
    }
    if (parts.length === 3) return sendJson(res, 200, withReadStore(runDir, runView));
    if (parts.length !== 4) throw new HttpError(404, "not found");
    if (resource === "events") {
      const after = seqParam(query.get("after"));
      const events = withReadStore(runDir, (s) => s.events.after(after));
      const body: ApiEventsResponse = { events, nextAfter: events.at(-1)?.seq ?? after };
      return sendJson(res, 200, body);
    }
    if (resource === "stream") return stream(req, res, runDir, seqParam(query.get("after")));
    if (resource === "report") {
      const file = confinedFile(runDir, "report.json");
      if (file === null) throw new HttpError(404, "report not found");
      return sendJson(res, 200, JSON.parse(readFileSync(file, "utf8")));
    }
    throw new HttpError(404, "not found");
  };

  const staticFile = (res: ServerResponse, parts: string[]): void => {
    const dist = opts.webDist;
    if (!dist || !existsSync(dist)) throw new HttpError(404, "not found; the dashboard is not built");
    const rel = parts.map(decodeSegment).join("/");
    const file = (rel === "" ? null : confinedFile(dist, rel)) ?? confinedFile(dist, "index.html");
    if (file === null) throw new HttpError(404, "not found");
    const type = CONTENT_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream";
    send(res, 200, type, readFileSync(file), type.startsWith("text/html") ? { "Content-Security-Policy": "default-src 'self'" } : {});
  };

  return createServer((req, res) => {
    try {
      // A web page that rebinds its own host name to 127.0.0.1 must not be able to read run data.
      const host = (req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
      if (host !== HOST && host !== "localhost" && host !== "[::1]") throw new HttpError(403, "unexpected Host header");
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { error: "method not allowed" }, { Allow: "GET, HEAD" });
        return;
      }
      // Split the raw path: URL normalisation would rewrite "..", which must be rejected rather than resolved.
      const raw = req.url ?? "/";
      const q = raw.indexOf("?");
      const parts = (q < 0 ? raw : raw.slice(0, q)).split("/").slice(1);
      if (parts.at(-1) === "") parts.pop();
      if (parts[0] === "api") api(req, res, parts, new URLSearchParams(q < 0 ? "" : raw.slice(q + 1)));
      else staticFile(res, parts);
    } catch (err) {
      if (res.headersSent) res.destroy();
      else if (err instanceof HttpError) sendJson(res, err.status, { error: err.message });
      else if (err instanceof RunNotFoundError) sendJson(res, 404, { error: "run not found" });
      else sendJson(res, 500, { error: "internal error" });
    }
  });
}

/** Listen on 127.0.0.1 (port 0 picks a free one). */
export async function startApiServer(opts: ApiServerOptions & { port: number }): Promise<ApiServer> {
  const server = createApiServer(opts);
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(opts.port, HOST, () => {
      server.off("error", fail);
      done();
    });
  });
  const { port } = server.address() as AddressInfo;
  return {
    server,
    url: `http://${HOST}:${port}/`,
    close: () =>
      new Promise<void>((done) => {
        server.close(() => done());
        // open SSE streams would otherwise keep the server alive
        server.closeAllConnections();
      }),
  };
}
