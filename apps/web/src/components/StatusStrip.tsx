import type { EventRecord, RunRecord } from "@encore/contracts";
import type { ConnectionState } from "../api.ts";
import { connectionText, isFixtureRun } from "../derive.ts";
import type { RunStateText } from "../derive.ts";
import { formatClock, formatElapsed, shortSha } from "../format.ts";

interface Props {
  run: RunRecord;
  events: EventRecord[];
  state: RunStateText;
  connection: ConnectionState;
  decisionCount: number;
}

export function StatusStrip({ run, events, state, connection, decisionCount }: Props) {
  const last = events[events.length - 1];
  const elapsed = last ? last.elapsedMs : run.endedAt ? Math.max(0, Date.parse(run.endedAt) - Date.parse(run.startedAt)) : 0;
  return (
    <div className="status-strip" data-testid="run-status" role="group" aria-label="Run status">
      {isFixtureRun(run.runId, events) ? (
        <p className="fixture-badge" data-testid="fixture-badge">
          FIXTURE DATA — not a real run
        </p>
      ) : null}
      <dl className="strip">
        <div>
          <dt>Run</dt>
          <dd data-testid="run-id">{run.runId}</dd>
        </div>
        <div>
          <dt>State</dt>
          <dd data-testid="run-state" className={`state-${state.toLowerCase()}`}>
            {state}
          </dd>
        </div>
        <div>
          <dt>Connection</dt>
          <dd data-testid="connection-state" className={`conn-${connection}`} aria-live="polite">
            {connectionText(connection)}
          </dd>
        </div>
        <div>
          <dt>Elapsed</dt>
          <dd>{formatElapsed(elapsed)}</dd>
        </div>
        <div>
          <dt>Last event</dt>
          <dd>{last ? `${last.action} at ${formatClock(last.at)}` : "none yet"}</dd>
        </div>
        <div>
          <dt>Source revision</dt>
          <dd title={run.baseSha}>
            <code>{shortSha(run.baseSha)}</code>
          </dd>
        </div>
        <div>
          <dt>Decisions</dt>
          <dd>
            <a
              href={`#/runs/${encodeURIComponent(run.runId)}`}
              data-testid="decision-count"
              onClick={(ev) => {
                ev.preventDefault();
                document.getElementById("decisions")?.scrollIntoView({ block: "start" });
              }}
            >
              {decisionCount} outstanding
            </a>
          </dd>
        </div>
      </dl>
    </div>
  );
}
