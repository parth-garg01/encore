import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ApiRunResponse, EventRecord, RunRecord } from "@encore/contracts";
import { createEventFeed, fetchRun, fetchRuns } from "./api.ts";
import type { ConnectionState } from "./api.ts";
import { isTerminalStatus, nightSentence, noDecisionsText, outstandingDecisions, runStateText, stateBanner } from "./derive.ts";
import { About } from "./components/About.tsx";
import { EventDetail } from "./components/EventDetail.tsx";
import { EventList } from "./components/EventList.tsx";
import { FindingView } from "./components/FindingView.tsx";
import { Capabilities, Decisions, ExportLinks, StateBanner } from "./components/Panels.tsx";
import { Cases } from "./components/Cases.tsx";
import { RunTabs, TabPanel, toRunTab } from "./components/RunTabs.tsx";
import type { RunTab } from "./components/RunTabs.tsx";
import { StatusStrip } from "./components/StatusStrip.tsx";
import { Timeline } from "./components/Timeline.tsx";

// ---------------------------------------------------------------------------
// Hash routing
// ---------------------------------------------------------------------------

type Route =
  { name: "overview"; runId: string | null; tab: RunTab } | { name: "about" } | { name: "finding"; runId: string; findingId: string };

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function parseRoute(hash: string): Route {
  const parts = hash.replace(/^#\/?/, "").split("/").filter(Boolean).map(safeDecode);
  if (parts[0] === "about") return { name: "about" };
  if (parts[0] === "runs" && parts[1]) {
    if (parts[2] === "findings" && parts[3]) return { name: "finding", runId: parts[1], findingId: parts[3] };
    return { name: "overview", runId: parts[1], tab: toRunTab(parts[2]) };
  }
  return { name: "overview", runId: null, tab: "timeline" };
}

function useRoute(): Route {
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const onChange = (): void => setHash(window.location.hash);
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return useMemo(() => parseRoute(hash), [hash]);
}

// ---------------------------------------------------------------------------
// Data hooks
// ---------------------------------------------------------------------------

type RunsState = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; runs: RunRecord[] };

function sortNewestFirst(runs: RunRecord[]): RunRecord[] {
  return [...runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.runId.localeCompare(a.runId));
}

function useRuns(): { state: RunsState; reload: () => void } {
  const [state, setState] = useState<RunsState>({ status: "loading" });
  const reload = useCallback(() => {
    fetchRuns().then(
      (r) => setState({ status: "ready", runs: sortNewestFirst(r.runs) }),
      (err: unknown) => setState({ status: "error", message: err instanceof Error ? err.message : "request failed" }),
    );
  }, []);
  useEffect(() => {
    reload();
    const timer = setInterval(() => {
      fetchRuns().then(
        (r) => setState({ status: "ready", runs: sortNewestFirst(r.runs) }),
        () => undefined,
      );
    }, 15000);
    return () => clearInterval(timer);
  }, [reload]);
  return { state, reload };
}

type DetailState =
  | { runId: string; status: "loading" }
  | { runId: string; status: "error"; message: string }
  | { runId: string; status: "ready"; data: ApiRunResponse };

function useRunDetail(runId: string, eventCount: number): { detail: DetailState | null; reload: () => void } {
  const [detail, setDetail] = useState<DetailState | null>(null);
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setDetail((prev) => (prev && prev.runId === runId && prev.status === "ready" ? prev : { runId, status: "loading" }));
    fetchRun(runId).then(
      (data) => !cancelled && setDetail({ runId, status: "ready", data }),
      (err: unknown) => !cancelled && setDetail({ runId, status: "error", message: err instanceof Error ? err.message : "request failed" }),
    );
    return () => {
      cancelled = true;
    };
  }, [runId, nonce]);
  // Refresh the run summary (status, findings, candidates) shortly after new events arrive.
  const firstCount = useRef(eventCount);
  useEffect(() => {
    if (eventCount === firstCount.current) return;
    const t = setTimeout(() => setNonce((n) => n + 1), 600);
    return () => clearTimeout(t);
  }, [eventCount]);
  return { detail, reload: () => setNonce((n) => n + 1) };
}

// ---------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------

function Wordmark() {
  return (
    <a className="wordmark" href="#/" aria-label="Encore, home">
      <span className="wordmark-text" aria-hidden="true">
        encore
      </span>
      <svg className="wordmark-arc" viewBox="0 0 120 18" aria-hidden="true" focusable="false">
        <path d="M4 4 Q60 22 116 4" fill="none" strokeWidth="3.5" strokeLinecap="round" />
        <path d="M18 4 Q60 17 102 4" fill="none" strokeWidth="2" strokeLinecap="round" opacity="0.55" />
      </svg>
    </a>
  );
}

function Header({ route, runs, selectedRunId }: { route: Route; runs: RunRecord[]; selectedRunId: string | null }) {
  const runHref = selectedRunId ? `#/runs/${encodeURIComponent(selectedRunId)}` : "#/";
  return (
    <header className="site-header">
      <Wordmark />
      <nav aria-label="Primary">
        <a href={runHref} aria-current={route.name !== "about" ? "page" : undefined}>
          Run
        </a>
        <a href="#/about" aria-current={route.name === "about" ? "page" : undefined}>
          About
        </a>
      </nav>
      <label className="run-select">
        <span>Run</span>
        <select
          value={selectedRunId ?? ""}
          disabled={runs.length === 0}
          onChange={(ev) => {
            window.location.hash = `#/runs/${encodeURIComponent(ev.target.value)}`;
          }}
        >
          {runs.length === 0 ? <option value="">No runs</option> : null}
          {selectedRunId && !runs.some((r) => r.runId === selectedRunId) ? <option value={selectedRunId}>{selectedRunId}</option> : null}
          {runs.map((r) => (
            <option key={r.runId} value={r.runId}>
              {r.runId} ({r.status})
            </option>
          ))}
        </select>
      </label>
    </header>
  );
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

function RunOverview({ runId, tab }: { runId: string; tab: RunTab }) {
  const [events, setEvents] = useState<EventRecord[]>([]);
  const { detail, reload: reloadDetail } = useRunDetail(runId, events.length);
  const [connection, setConnection] = useState<ConnectionState>("connecting");
  const [selectedSeq, setSelectedSeq] = useState<number | null>(null);
  const [fresh, setFresh] = useState<ReadonlySet<number>>(new Set());
  const runData = detail && detail.runId === runId && detail.status === "ready" ? detail.data : null;
  const terminalRef = useRef(false);
  terminalRef.current = runData ? isTerminalStatus(runData.run.status) : false;
  const ready = runData !== null;

  useEffect(() => {
    if (!ready) return;
    setEvents([]);
    setConnection("connecting");
    setSelectedSeq(null);
    setFresh(new Set());
    let settled = false;
    let known = new Set<number>();
    const feed = createEventFeed(runId, {
      isTerminal: () => terminalRef.current,
      onEvents: (all) => {
        const added = all.filter((e) => !known.has(e.seq)).map((e) => e.seq);
        known = new Set(all.map((e) => e.seq));
        setEvents(all);
        if (settled && added.length > 0) setFresh((prev) => new Set([...prev, ...added]));
      },
      onState: (s) => {
        if (s !== "connecting") settled = true;
        setConnection(s);
      },
    });
    return () => feed.close();
  }, [runId, ready]);

  if (!detail || detail.runId !== runId || detail.status === "loading") return <p role="status">Loading run…</p>;
  if (detail.status === "error") {
    return (
      <div role="alert" data-testid="api-error">
        <p className="tone-orange">Cannot reach the Encore API ({detail.message}).</p>
        <button type="button" onClick={reloadDetail}>
          Retry
        </button>
      </div>
    );
  }

  return (
    <RunView
      data={detail.data}
      tab={tab}
      events={events}
      connection={connection}
      selectedSeq={selectedSeq}
      fresh={fresh}
      onSelect={setSelectedSeq}
    />
  );
}

interface RunViewProps {
  data: ApiRunResponse;
  tab: RunTab;
  events: EventRecord[];
  connection: ConnectionState;
  selectedSeq: number | null;
  fresh: ReadonlySet<number>;
  onSelect: (seq: number) => void;
}

/** The loaded run, without data loading, so that a test can render each state. */
export function RunView({ data, tab, events, connection, selectedSeq, fresh, onSelect }: RunViewProps) {
  const { run, cases, findings, candidates, capabilities } = data;
  const state = runStateText(run, cases, events, connection);
  const decisions = outstandingDecisions(findings, candidates);
  const selected = events.find((e) => e.seq === selectedSeq) ?? null;
  const blockedCases = cases.filter((c) => c.phase === "blocked");
  const blockedCaps = capabilities.filter((c) => c.status === "blocked");

  return (
    <>
      <p className="lead" data-testid="night-sentence">
        {nightSentence(run, cases, findings, candidates)}
      </p>
      <StatusStrip run={run} events={events} state={state} connection={connection} decisionCount={decisions.length} />
      <StateBanner info={stateBanner(state)} />
      {blockedCases.length > 0 || blockedCaps.length > 0 ? (
        <p className="banner tone-red" data-testid="blocked">
          Blocked:{" "}
          {blockedCases.length > 0 ? (
            <a href={`#/runs/${encodeURIComponent(run.runId)}/cases`}>
              {blockedCases.length} {blockedCases.length === 1 ? "case" : "cases"}
            </a>
          ) : null}
          {blockedCases.length > 0 && blockedCaps.length > 0 ? " and " : null}
          {blockedCaps.length > 0 ? (
            <a href={`#/runs/${encodeURIComponent(run.runId)}/report`}>{blockedCaps.map((c) => c.name).join(", ")}</a>
          ) : null}
        </p>
      ) : null}
      {connection === "disconnected" ? (
        <p className="banner tone-orange" role="alert">
          Disconnected — the live feed cannot reach the Encore API. Showing the events received so far.
        </p>
      ) : null}
      <RunTabs runId={run.runId} current={tab} counts={{ findings: findings.length, cases: cases.length, events: events.length }} />
      <TabPanel id="timeline" current={tab}>
        <h2>Timeline</h2>
        <Timeline events={events} selectedSeq={selected?.seq ?? null} freshSeqs={fresh} onSelect={onSelect} />
        {tab === "timeline" ? <EventDetail event={selected} /> : null}
      </TabPanel>
      <TabPanel id="findings" current={tab}>
        <Decisions runId={run.runId} decisions={decisions} emptyText={noDecisionsText(cases)} />
      </TabPanel>
      <TabPanel id="cases" current={tab}>
        <Cases runId={run.runId} cases={cases} findings={findings} />
      </TabPanel>
      <TabPanel id="events" current={tab}>
        <div className="two-col events-col">
          <EventList events={events} selectedSeq={selected?.seq ?? null} freshSeqs={fresh} onSelect={onSelect} />
          {tab === "events" ? <EventDetail event={selected} /> : null}
        </div>
      </TabPanel>
      <TabPanel id="report" current={tab}>
        <ExportLinks runId={run.runId} />
        <Capabilities capabilities={capabilities} />
      </TabPanel>
    </>
  );
}

interface OverviewProps {
  runs: RunsState;
  selectedRunId: string | null;
  tab: RunTab;
  reloadRuns: () => void;
}

function Overview({ runs, selectedRunId, tab, reloadRuns }: OverviewProps) {
  if (runs.status === "loading") {
    return (
      <main className="page" id="main">
        <h1>Run result</h1>
        <p role="status">Loading runs…</p>
      </main>
    );
  }
  if (runs.status === "error") {
    return (
      <main className="page" id="main">
        <h1>Run result</h1>
        <div role="alert" data-testid="api-error">
          <p className="tone-orange">Cannot reach the Encore API ({runs.message}).</p>
          <button type="button" onClick={reloadRuns}>
            Retry
          </button>
        </div>
      </main>
    );
  }
  return (
    <main className="page" id="main">
      <h1>Run result</h1>
      {selectedRunId === null ? (
        <p className="lead" data-testid="night-sentence">
          {nightSentence(null, [], [], [])}
        </p>
      ) : (
        <RunOverview runId={selectedRunId} tab={tab} />
      )}
    </main>
  );
}

export function App() {
  const route = useRoute();
  const { state: runs, reload } = useRuns();
  const runList = runs.status === "ready" ? runs.runs : [];
  const selectedRunId = route.name === "about" ? (runList[0]?.runId ?? null) : (route.runId ?? runList[0]?.runId ?? null);
  const headerRunId = route.name === "about" ? null : selectedRunId;

  return (
    <>
      <a
        className="skip"
        href="#main"
        onClick={(ev) => {
          ev.preventDefault();
          document.getElementById("main")?.focus();
        }}
      >
        Skip to content
      </a>
      <Header route={route} runs={runList} selectedRunId={headerRunId ?? runList[0]?.runId ?? null} />
      {route.name === "about" ? (
        <About />
      ) : route.name === "finding" ? (
        <FindingView key={`${route.runId}/${route.findingId}`} runId={route.runId} findingId={route.findingId} />
      ) : (
        <Overview key={selectedRunId ?? "none"} runs={runs} selectedRunId={selectedRunId} tab={route.tab} reloadRuns={reload} />
      )}
      <footer className="site-footer">Encore — an overnight reliability shift. Synthetic data, loopback only.</footer>
    </>
  );
}
