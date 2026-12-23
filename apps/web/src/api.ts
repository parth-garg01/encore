import type { ApiEventsResponse, ApiFindingResponse, ApiRunResponse, ApiRunsResponse, EventRecord, ReportRecord } from "@encore/contracts";
import { findGaps, lastContiguousSeq, mergeEvents } from "./events.ts";

export class ApiError extends Error {
  override name = "ApiError";
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request(path: string): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(path, { headers: { Accept: "application/json, text/plain" } });
  } catch (err) {
    throw new ApiError(0, err instanceof Error ? err.message : "network error");
  }
  if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
  return res;
}

async function getJson<T>(path: string): Promise<T> {
  const res = await request(path);
  return (await res.json()) as T;
}

/** An ID from the address bar becomes a path segment; "." and ".." would survive encodeURIComponent and change the path. */
const isId = (id: string): boolean => /^[A-Za-z0-9_-]+$/.test(id);
function segment(id: string): string {
  if (!isId(id)) throw new ApiError(400, "invalid ID");
  return id;
}
const runPath = (runId: string): string => `/api/runs/${segment(runId)}`;

export const fetchRuns = (): Promise<ApiRunsResponse> => getJson<ApiRunsResponse>("/api/runs");
export const fetchRun = async (runId: string): Promise<ApiRunResponse> => getJson<ApiRunResponse>(runPath(runId));
export const fetchFinding = async (runId: string, findingId: string): Promise<ApiFindingResponse> =>
  getJson<ApiFindingResponse>(`${runPath(runId)}/findings/${segment(findingId)}`);
export const fetchReport = async (runId: string): Promise<ReportRecord> => getJson<ReportRecord>(`${runPath(runId)}/report`);

/** Same-origin artifact URL, or null when the relative path could escape the run directory. */
export function artifactHref(runId: string, relPath: string): string | null {
  if (
    !isId(runId) ||
    !relPath ||
    relPath.startsWith("/") ||
    relPath.includes("\\") ||
    relPath.includes("\0") ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(relPath)
  )
    return null;
  const parts = relPath.split("/");
  if (parts.some((p) => p === ".." || p === "." || p === "")) return null;
  return `${runPath(runId)}/artifacts/${parts.map(encodeURIComponent).join("/")}`;
}

export async function fetchArtifactText(runId: string, relPath: string): Promise<string> {
  const href = artifactHref(runId, relPath);
  if (!href) throw new ApiError(400, "unsafe artifact path");
  const res = await request(href);
  return res.text();
}

// ---------------------------------------------------------------------------
// Event feed: history, then SSE, with reconnect, polling fallback and gap repair
// ---------------------------------------------------------------------------

export type ConnectionState = "connecting" | "live" | "reconnecting" | "polling" | "disconnected" | "historical";

export interface EventFeedHandlers {
  /** Receives the full merged, ascending event list every time it grows. */
  onEvents: (events: EventRecord[]) => void;
  onState: (state: ConnectionState) => void;
  /** True when the run has finished (completed, failed or stopped): an open stream is then shown as "historical". */
  isTerminal?: () => boolean;
}

export interface EventFeedOptions {
  fetchImpl?: typeof fetch;
  eventSourceFactory?: (url: string) => EventSource;
  /** Retry delays for SSE reconnects. Defaults to 500 ms, 1 s, 2 s, 5 s. */
  backoffMs?: number[];
  pollIntervalMs?: number;
  sseRetryMs?: number;
  /** Consecutive SSE failures before polling takes over. */
  maxSseFailures?: number;
}

export interface EventFeed {
  close(): void;
}

export function createEventFeed(runId: string, handlers: EventFeedHandlers, options: EventFeedOptions = {}): EventFeed {
  if (!isId(runId)) {
    handlers.onState("disconnected");
    return { close: () => undefined };
  }
  const doFetch = options.fetchImpl ?? ((input: string) => fetch(input));
  const makeSource = options.eventSourceFactory ?? ((url: string) => new EventSource(url));
  const backoff = options.backoffMs ?? [500, 1000, 2000, 5000];
  const pollMs = options.pollIntervalMs ?? 2000;
  const sseRetryMs = options.sseRetryMs ?? 15000;
  const maxFailures = options.maxSseFailures ?? 3;
  const base = runPath(runId);

  let events: EventRecord[] = [];
  let closed = false;
  let state: ConnectionState | null = null;
  let source: EventSource | null = null;
  let failures = 0;
  let historyLoaded = false;
  let polling = false;
  let pollBusy = false;
  let gapBusy = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let sseTimer: ReturnType<typeof setInterval> | undefined;

  const setState = (next: ConnectionState): void => {
    if (closed || next === state) return;
    state = next;
    handlers.onState(next);
  };

  const ingest = (incoming: EventRecord[]): boolean => {
    const mine = incoming.filter((e) => e.runId === runId);
    const merged = mergeEvents(events, mine);
    if (merged.length === events.length) return false;
    events = merged;
    handlers.onEvents(events);
    return true;
  };

  const fetchPage = async (after: number): Promise<ApiEventsResponse> => {
    const res = await doFetch(`${base}/events?after=${after}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as ApiEventsResponse;
  };

  /** Pull every page after `after`, following nextAfter until the server has nothing more. */
  const pullFrom = async (after: number): Promise<void> => {
    let cursor = after;
    for (let i = 0; i < 10_000 && !closed; i++) {
      const page = await fetchPage(cursor);
      if (closed) return;
      ingest(page.events);
      const next = Math.max(typeof page.nextAfter === "number" ? page.nextAfter : cursor, cursor);
      if (page.events.length === 0 || next <= cursor) return;
      cursor = next;
    }
  };

  const closeSource = (): void => {
    if (source) {
      source.onopen = null;
      source.onmessage = null;
      source.onerror = null;
      source.close();
      source = null;
    }
  };

  const repairGaps = (): void => {
    if (gapBusy || findGaps(events).length === 0) return;
    gapBusy = true;
    pullFrom(lastContiguousSeq(events))
      .catch(() => undefined)
      .finally(() => {
        gapBusy = false;
      });
  };

  const leavePolling = (): void => {
    polling = false;
    clearInterval(pollTimer);
    clearInterval(sseTimer);
    pollTimer = undefined;
    sseTimer = undefined;
  };

  const poll = async (): Promise<void> => {
    if (pollBusy || closed) return;
    pollBusy = true;
    try {
      await pullFrom(lastContiguousSeq(events));
      historyLoaded = true;
      if (polling) setState("polling");
    } catch {
      if (polling) setState("disconnected");
    } finally {
      pollBusy = false;
    }
  };

  const enterPolling = (): void => {
    if (polling) return;
    polling = true;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    setState("polling");
    void poll();
    pollTimer = setInterval(() => void poll(), pollMs);
    sseTimer = setInterval(() => {
      if (!source && historyLoaded) openSource();
    }, sseRetryMs);
  };

  const handleFailure = (): void => {
    closeSource();
    if (closed) return;
    if (polling) return;
    failures++;
    if (failures >= maxFailures) {
      enterPolling();
      return;
    }
    setState("reconnecting");
    const delay = backoff[Math.min(failures - 1, backoff.length - 1)] ?? 5000;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void reconnect();
    }, delay);
  };

  const openSource = (): void => {
    if (closed || source) return;
    const after = lastContiguousSeq(events);
    const es = makeSource(`${base}/stream?after=${after}`);
    source = es;
    es.onopen = () => {
      if (source !== es) return;
      failures = 0;
      if (polling) leavePolling();
      setState(handlers.isTerminal?.() ? "historical" : "live");
    };
    es.onmessage = (msg: MessageEvent) => {
      if (source !== es || typeof msg.data !== "string") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(msg.data);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== "object" || typeof (parsed as EventRecord).seq !== "number") return;
      if (ingest([parsed as EventRecord]) && handlers.isTerminal?.() && !polling) setState("live");
      repairGaps();
    };
    es.onerror = () => {
      if (source !== es) return;
      handleFailure();
    };
  };

  const loadHistory = async (): Promise<void> => {
    try {
      await pullFrom(0);
    } catch {
      if (!closed) handleFailure();
      return;
    }
    if (closed) return;
    historyLoaded = true;
    openSource();
  };

  const reconnect = async (): Promise<void> => {
    if (closed) return;
    if (!historyLoaded) await loadHistory();
    else openSource();
  };

  setState("connecting");
  void loadHistory();

  return {
    close() {
      closed = true;
      clearTimeout(retryTimer);
      leavePolling();
      closeSource();
    },
  };
}
