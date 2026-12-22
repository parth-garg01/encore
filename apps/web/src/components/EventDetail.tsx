import type { EventRecord } from "@encore/contracts";
import { artifactHref } from "../api.ts";
import { detailValue, formatIst, formatUtc, nextRole, statusLabel, statusTone } from "../format.ts";

const SKIP_INPUT = new Set(["checkpointGeneration", "artifact", "path"]);

function findingHref(runId: string, findingId: string): string {
  return `#/runs/${encodeURIComponent(runId)}/findings/${encodeURIComponent(findingId)}`;
}

function ArtifactField({ runId, detail }: { runId: string; detail: EventRecord["detail"] }) {
  const raw = detail["artifact"] ?? detail["path"];
  if (typeof raw !== "string" || raw === "") return <>none</>;
  const href = artifactHref(runId, raw);
  return href ? <a href={href}>{raw}</a> : <>{raw}</>;
}

export function EventDetail({ event }: { event: EventRecord | null }) {
  if (!event) {
    return (
      <section className="detail" data-testid="event-detail" aria-labelledby="detail-heading">
        <h2 id="detail-heading">Event detail</h2>
        <p className="empty">Select an event on the timeline or in the list to see what happened.</p>
      </section>
    );
  }
  const d = event.detail;
  const inputs = Object.entries(d).filter(([k]) => !SKIP_INPUT.has(k));
  const decisionText = [d["reason"], d["strategy"], d["summary"]].filter((v) => typeof v === "string" && v !== "").join(" · ");
  const role = nextRole(event);
  const checkpoint = d["checkpointGeneration"];
  return (
    <section className="detail" data-testid="event-detail" aria-labelledby="detail-heading">
      <h2 id="detail-heading">
        Event #{event.seq}: {event.action}
      </h2>
      <dl className="facts">
        <dt>Actor</dt>
        <dd>{event.actor}</dd>
        <dt>Action</dt>
        <dd>{event.action}</dd>
        <dt>Status</dt>
        <dd className={`tone-${statusTone(event.status)}`}>{statusLabel(event.status)}</dd>
        <dt>Time</dt>
        <dd>
          {formatUtc(event.at)} · {formatIst(event.at)}
        </dd>
        <dt>Case</dt>
        <dd>{event.caseId ?? "none"}</dd>
        <dt>Finding</dt>
        <dd>{event.findingId ? <a href={findingHref(event.runId, event.findingId)}>{event.findingId}</a> : "none"}</dd>
        <dt>Candidate</dt>
        <dd>{event.candidateId ?? "none"}</dd>
        <dt>Input</dt>
        <dd>{inputs.length ? inputs.map(([k, v]) => `${k}: ${detailValue(v)}`).join(", ") : "none"}</dd>
        <dt>Decision</dt>
        <dd>
          {statusLabel(event.status)}
          {decisionText ? ` — ${decisionText}` : ""}
        </dd>
        <dt>Next role</dt>
        <dd>{role ?? "none"}</dd>
        <dt>Checkpoint</dt>
        <dd>{checkpoint === undefined || checkpoint === null ? "not recorded" : `generation ${detailValue(checkpoint)}`}</dd>
        <dt>Supporting artifact</dt>
        <dd>
          <ArtifactField runId={event.runId} detail={d} />
        </dd>
      </dl>
      <h3>Full detail</h3>
      {Object.keys(d).length === 0 ? (
        <p className="muted">No detail fields.</p>
      ) : (
        <table className="kv">
          <caption className="sr-only">Every detail field of event {event.seq}</caption>
          <tbody>
            {Object.entries(d).map(([k, v]) => (
              <tr key={k}>
                <th scope="row">{k}</th>
                <td>{detailValue(v)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
