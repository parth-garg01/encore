import type { Candidate, Capability } from "@encore/contracts";
import { artifactHref } from "../api.ts";
import type { Decision } from "../derive.ts";
import type { StateBannerInfo } from "../derive.ts";

export function StateBanner({ info }: { info: StateBannerInfo }) {
  return (
    <p className={`banner tone-${info.tone}`} data-testid="state-banner" role="status">
      {info.text}
    </p>
  );
}

export function Decisions({ runId, decisions, emptyText }: { runId: string; decisions: Decision[]; emptyText: string }) {
  return (
    <section id="decisions" aria-labelledby="decisions-heading" data-testid="decisions">
      <h2 id="decisions-heading">Outstanding decisions</h2>
      {decisions.length === 0 ? (
        <p className="empty">{emptyText}</p>
      ) : (
        <ul className="plain">
          {decisions.map((d) => (
            <li key={`${d.kind}-${d.id}`} data-testid="decision-item">
              <a href={`#/runs/${encodeURIComponent(runId)}/findings/${encodeURIComponent(d.findingId)}`}>{d.label}</a>
              <span className="muted"> — {d.detail}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function Capabilities({ capabilities }: { capabilities: Capability[] }) {
  if (capabilities.length === 0) return null;
  return (
    <section aria-labelledby="cap-heading" data-testid="capabilities">
      <h2 id="cap-heading">Capabilities</h2>
      <ul className="plain">
        {capabilities.map((c) => (
          <li key={c.name}>
            <strong>{c.name}</strong>{" "}
            <span className={`status tone-${c.status === "ready" ? "teal" : c.status === "blocked" ? "red" : "muted"}`}>
              {c.status === "blocked" ? "Blocked" : c.status[0]?.toUpperCase() + c.status.slice(1)}
            </span>
            <span className="muted"> — {c.detail}</span>
            {c.fix ? <span className="muted"> Fix: {c.fix}</span> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function ExportLinks({ runId }: { runId: string }) {
  const id = encodeURIComponent(runId);
  return (
    <section aria-labelledby="export-heading" data-testid="export-links">
      <h2 id="export-heading">Export</h2>
      <ul className="plain inline">
        <li>
          <a href={`/api/runs/${id}/report`}>Report JSON</a>
        </li>
        <li>
          <a href={artifactHref(runId, "report.md") ?? "#"}>Report Markdown</a>
        </li>
        <li>
          <a href={artifactHref(runId, "report.html") ?? "#"}>Report HTML</a>
        </li>
      </ul>
    </section>
  );
}

export function candidatesOfFinding(candidates: Candidate[], findingId: string): Candidate[] {
  return candidates.filter((c) => c.findingId === findingId);
}
