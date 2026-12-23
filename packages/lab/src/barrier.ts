import http from "node:http";
import type { AddressInfo } from "node:net";
import { Hook, nowIso } from "@encore/contracts";

const LOOPBACK = "127.0.0.1";
const MAX_BODY_BYTES = 16 * 1024;

export interface BarrierPlan {
  /** Requests carrying another lab id are refused (cross-case guard). */
  labId: string;
  /** The hook to hold at; null holds nothing (control runs). */
  hook: Hook | null;
  /** How many times the worker is held at `hook` on the locked order. */
  interruptions: number;
  /** When given, only this order may be held. Otherwise the first held order is locked. */
  targetOrderId: string | null;
}

export interface BarrierPass {
  hook: Hook;
  ctx: Record<string, unknown>;
  pid: number;
  at: string;
  /** True when the request was held (and so also reported through `onHold`). */
  held: boolean;
}

export interface BarrierHold {
  hook: Hook;
  ctx: Record<string, unknown>;
  pid: number;
  at: string;
  /** Answers the waiting client with `{action:"continue"}`. Safe to call twice and after the client is gone. */
  release(): void;
  /** Releases a hold that is not an interruption and arms the barrier again. Safe to call twice and after the client is gone. */
  discard(): void;
}

export interface BarrierServer {
  url: string;
  port: number;
  /** Number of holds that happened so far, without the discarded ones. */
  interruptionsDone(): number;
  passes(): BarrierPass[];
  /** Releases every pending hold, drops all connections and stops listening. */
  close(): Promise<void>;
}

export interface BarrierCallbacks {
  onHold: (h: BarrierHold) => void;
  onPass?: (p: BarrierPass) => void;
}

function send(res: http.ServerResponse, status: number, body: unknown, extra: http.OutgoingHttpHeaders = {}): void {
  if (res.headersSent || res.destroyed || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload), ...extra });
  res.end(payload);
}

/** Body text, or null when it exceeds the limit or the request failed. */
function readBody(req: http.IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on("data", (chunk: Buffer) => {
      if (over) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        over = true;
        chunks.length = 0;
        resolve(null);
      } else {
        chunks.push(chunk);
      }
    });
    req.on("end", () => {
      if (!over) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", () => resolve(null));
  });
}

interface PendingHold {
  res: http.ServerResponse;
  release: () => void;
}

export async function startBarrierServer(plan: BarrierPlan, o: BarrierCallbacks): Promise<BarrierServer> {
  let remaining = Math.max(0, plan.interruptions);
  let locked: string | null = plan.targetOrderId;
  let done = 0;
  const passes: BarrierPass[] = [];
  const pending = new Set<PendingHold>();

  const shouldHold = (hook: Hook, orderId: unknown): orderId is string =>
    plan.hook !== null && hook === plan.hook && remaining > 0 && typeof orderId === "string" && (locked === null || orderId === locked);

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", `http://${LOOPBACK}`);
    if (req.method !== "POST" || url.pathname !== "/barrier") {
      req.resume();
      send(res, 404, { error: "not_found" });
      return;
    }
    const text = await readBody(req);
    if (text === null) {
      send(res, 413, { error: "body_too_large" }, { connection: "close" });
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      send(res, 400, { error: "invalid_json" });
      return;
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      send(res, 400, { error: "body_must_be_an_object" });
      return;
    }
    const b = body as Record<string, unknown>;
    if (b.labId !== plan.labId) {
      send(res, 403, { error: "lab_id_mismatch" });
      return;
    }
    const hook = Hook.safeParse(b.hook);
    if (!hook.success) {
      send(res, 400, { error: "invalid_hook" });
      return;
    }
    if (typeof b.pid !== "number" || !Number.isInteger(b.pid) || b.pid <= 0) {
      send(res, 400, { error: "invalid_pid" });
      return;
    }
    const ctx = b.ctx !== null && typeof b.ctx === "object" && !Array.isArray(b.ctx) ? (b.ctx as Record<string, unknown>) : {};

    const orderId = ctx.orderId;
    const held = shouldHold(hook.data, orderId);
    const pass: BarrierPass = { hook: hook.data, ctx, pid: b.pid, at: nowIso(), held };
    passes.push(pass);
    try {
      o.onPass?.({ ...pass });
    } catch {
      // A broken observer must not decide the barrier.
    }

    if (!held) {
      send(res, 200, { action: "continue" });
      return;
    }

    remaining -= 1;
    done += 1;
    locked ??= orderId;
    let released = false;
    const entry: PendingHold = {
      res,
      release: () => {
        if (released) return;
        released = true;
        pending.delete(entry);
        send(res, 200, { action: "continue" });
      },
    };
    pending.add(entry);
    // The worker may be killed while it waits: the socket goes away and there is nothing left to answer.
    res.once("close", () => {
      released = true;
      pending.delete(entry);
    });
    let discarded = false;
    const discard = (): void => {
      if (!discarded) {
        discarded = true;
        remaining += 1;
        done -= 1;
      }
      entry.release();
    };
    o.onHold({ hook: hook.data, ctx, pid: b.pid, at: pass.at, release: entry.release, discard });
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else send(res, 500, { error: "internal_error" });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, LOOPBACK, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://${LOOPBACK}:${port}`,
    port,
    interruptionsDone: () => done,
    passes: () => passes.map((p) => ({ ...p })),
    async close() {
      const flushed = [...pending].map(
        (p) =>
          new Promise<void>((resolve) => {
            p.res.once("finish", () => resolve());
            p.res.once("close", () => resolve());
            p.release();
          }),
      );
      await Promise.all(flushed);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
