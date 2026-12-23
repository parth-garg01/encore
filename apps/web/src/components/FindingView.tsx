import { useEffect, useRef, useState } from "react";
import type { ApiFindingResponse, Candidate, Observation } from "@encore/contracts";
import { fetchArtifactText, fetchFinding } from "../api.ts";
import { verificationSteps } from "../derive.ts";
import { safeExternalUrl, verdictLabel, verdictTone } from "../format.ts";
import { ExportLinks } from "./Panels.tsx";

type Load<T> = { state: "loading" } | { state: "error"; message: string } | { state: "ready"; data: T };

const yesNo = (v: boolean | null): string => (v === null ? "unknown" : v ? "yes" : "no");

function latest(observations: Observation[], pred: (o: Observation) => boolean): Observation | undefined {
  return observations.filter(pred).sort((a, b) => b.attempt - a.attempt || b.at.localeCompare(a.at))[0];
}

function BeforeAfter({ observations }: { observations: Observation[] }) {
  const baseline = latest(observations, (o) => o.revision === "baseline" && o.kind !== "control");
  const candidate = latest(observations, (o) => o.revision === "candidate" && o.kind !== "control");
  const shown = [baseline, candidate].filter((o): o is Observation => o !== undefined);
  const orderIds = [...new Set(shown.flatMap((o) => o.counts.map((c) => c.orderId)))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return (
    <section aria-labelledby="ba-heading">
      <h2 id="ba-heading">Before and after</h2>
      <div className="table-scroll">
        <table className="data" data-testid="before-after">
          <caption className="sr-only">The same orders and scenario on the baseline and on the candidate fix</caption>
          <thead>
            <tr>
              <th scope="col">Order</th>
              <th scope="col">Revision</th>
              <th scope="col">Charges</th>
              <th scope="col">Orders</th>
              <th scope="col">Receipts</th>
              <th scope="col">Verdict</th>
            </tr>
          </thead>
          <tbody>
            {orderIds.map((orderId) =>
              [
                { label: "Before (baseline)", obs: baseline },
                { label: "After (candidate)", obs: candidate },
              ].map(({ label, obs }) => {
                const counts = obs?.counts.find((c) => c.orderId === orderId);
                if (!obs) {
                  return label.startsWith("After") ? (
                    <tr key={`${orderId}-${label}`}>
                      <td>{orderId}</td>
                      <td>{label}</td>
                      <td colSpan={4}>No candidate replay yet</td>
                    </tr>
                  ) : null;
                }
                if (!counts) return null;
                return (
                  <tr key={`${orderId}-${label}`}>
                    <td>{orderId}</td>
                    <td>{label}</td>
                    <td>{counts.charges}</td>
                    <td>{counts.orders}</td>
                    <td>{counts.receipts}</td>
                    <td className={`tone-${verdictTone(obs.verdict)}`}>{verdictLabel(obs.verdict)}</td>
                  </tr>
                );
              }),
            )}
            {orderIds.length === 0 ? (
              <tr>
                <td colSpan={6}>No observations recorded yet.</td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
      <h3>Durable identifiers</h3>
      {shown.length === 0 ? (
        <p className="muted">None recorded.</p>
      ) : (
        <ul className="plain" data-testid="row-ids">
          {shown.map((o) => (
            <li key={`${o.revision}-${o.kind}-${o.attempt}`}>
              <strong>
                {o.revision} {o.kind}, attempt {o.attempt}
              </strong>
              <div className="muted">
                charges: {o.persistedRowIds.charges.join(", ") || "none"}; orders: {o.persistedRowIds.orders.join(", ") || "none"};
                receipts: {o.persistedRowIds.receipts.join(", ") || "none"}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Diff({ runId, candidate }: { runId: string; candidate: Candidate | undefined }) {
  const patchPath = candidate?.patchPath ?? null;
  const [load, setLoad] = useState<Load<string>>({ state: "loading" });
  useEffect(() => {
    if (!patchPath) return;
    let cancelled = false;
    setLoad({ state: "loading" });
    fetchArtifactText(runId, patchPath).then(
      (text) => !cancelled && setLoad({ state: "ready", data: text }),
      (err: unknown) => !cancelled && setLoad({ state: "error", message: err instanceof Error ? err.message : "failed" }),
    );
    return () => {
      cancelled = true;
    };
  }, [runId, patchPath]);

  return (
    <section aria-labelledby="diff-heading">
      <h2 id="diff-heading">Proposed change</h2>
      {!patchPath ? (
        <p className="muted">No diff recorded for this candidate.</p>
      ) : load.state === "loading" ? (
        <p className="muted" role="status">
          Loading diff…
        </p>
      ) : load.state === "error" ? (
        <p className="tone-orange">Diff unavailable ({load.message}).</p>
      ) : (
        <pre className="diff" data-testid="diff" tabIndex={0} aria-label={`Diff ${patchPath}`}>
          {load.data.split("\n").map((line, i) => (
            <span
              key={i}
              className={`diff-line ${line.startsWith("+") && !line.startsWith("+++") ? "add" : line.startsWith("-") && !line.startsWith("---") ? "del" : line.startsWith("@@") ? "hunk" : ""}`}
            >
              {line}
              {"\n"}
            </span>
          ))}
        </pre>
      )}
    </section>
  );
}

function ReplayCommand({ command }: { command: string }) {
  const codeRef = useRef<HTMLElement>(null);
  const [message, setMessage] = useState("");
  const selectText = (): void => {
    const el = codeRef.current;
    if (!el) return;
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  };
  const copy = async (): Promise<void> => {
    try {
      if (!navigator.clipboard) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(command);
      setMessage("Copied");
    } catch {
      selectText();
      setMessage("Selected — press Ctrl+C or Cmd+C to copy");
    }
  };
  return (
    <section aria-labelledby="replay-heading">
      <h2 id="replay-heading">Replay it yourself</h2>
      <p>
        <code ref={codeRef} data-testid="replay-command" className="command">
          {command}
        </code>
      </p>
      <p>
        <button type="button" data-testid="copy-replay" onClick={() => void copy()}>
          Copy replay command
        </button>{" "}
        <span role="status" aria-live="polite" className="muted">
          {message}
        </span>
      </p>
    </section>
  );
}

export function FindingContent({ runId, data }: { runId: string; data: ApiFindingResponse }) {
  const { finding, observations, candidates, timeline } = data;
  const candidate = candidates.find((c) => c.patchPath) ?? candidates[0];
  const gate = candidate?.gate ?? null;
  const gateUrl = safeExternalUrl(gate?.url);
  const steps = verificationSteps(finding.findingId, candidates, timeline);
  return (
    <>
      <h1>
        {finding.findingId}: <span className="h1-sub">{finding.summary}</span>
      </h1>
      <dl className="facts">
        <dt>Status</dt>
        <dd>{finding.status}</dd>
        <dt>Hook</dt>
        <dd>{finding.hook ?? "none"}</dd>
        <dt>Violated</dt>
        <dd>{finding.violatedInvariants.join(", ")}</dd>
        <dt>Control run</dt>
        <dd>{finding.controlResult}</dd>
        <dt>Impact</dt>
        <dd>{finding.businessImpact || "not recorded"}</dd>
        <dt>Case</dt>
        <dd>{finding.caseId}</dd>
      </dl>

      <BeforeAfter observations={observations} />
      <Diff runId={runId} candidate={candidate} />

      <section aria-labelledby="tests-heading">
        <h2 id="tests-heading">Test results</h2>
        <dl className="facts" data-testid="test-results">
          <dt>Regression test</dt>
          <dd>{candidate?.regressionTest.path ?? "not recorded"}</dd>
          <dt>Fails on baseline</dt>
          <dd>{yesNo(candidate?.regressionTest.failsOnBaseline ?? null)}</dd>
          <dt>Passes on candidate</dt>
          <dd>{yesNo(candidate?.regressionTest.passesOnCandidate ?? null)}</dd>
        </dl>
      </section>

      <section aria-labelledby="quality-heading">
        <h2 id="quality-heading">Quality status</h2>
        <p
          data-testid="quality-status"
          className={gate?.status === "passed" ? "tone-teal" : gate?.status === "failed" ? "tone-red" : "tone-muted"}
        >
          {gate ? `Quality gate: ${gate.status}` : "Quality gate unavailable"}
          {gate?.detail ? <span className="muted"> — {gate.detail}</span> : null}
          {gateUrl ? (
            <>
              {" "}
              <a href={gateUrl} target="_blank" rel="noopener noreferrer">
                Open quality report
              </a>
            </>
          ) : null}
        </p>
      </section>

      <ReplayCommand command={finding.replayCommand} />

      <details className="verification" data-testid="verification-timeline">
        <summary>How this fix was verified</summary>
        <ol>
          {steps.map((s) => (
            <li key={s.key} data-testid={`verify-${s.key}`}>
              <strong>{s.label}</strong>
              <div>
                Status: {s.status}. Timing: {s.timing}. Finding: {s.findingId}.
              </div>
            </li>
          ))}
        </ol>
      </details>

      <ExportLinks runId={runId} />
    </>
  );
}

export function FindingView({ runId, findingId }: { runId: string; findingId: string }) {
  const [load, setLoad] = useState<Load<ApiFindingResponse>>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setLoad({ state: "loading" });
    fetchFinding(runId, findingId).then(
      (data) => !cancelled && setLoad({ state: "ready", data }),
      (err: unknown) => !cancelled && setLoad({ state: "error", message: err instanceof Error ? err.message : "failed" }),
    );
    return () => {
      cancelled = true;
    };
  }, [runId, findingId, attempt]);

  return (
    <main className="page" id="main" data-testid="finding-view">
      <p>
        <a href={`#/runs/${encodeURIComponent(runId)}/findings`}>← Back to the findings of {runId}</a>
      </p>
      {load.state === "loading" ? (
        <p role="status">Loading finding…</p>
      ) : load.state === "error" ? (
        <div role="alert">
          <p className="tone-orange">Cannot load this finding ({load.message}).</p>
          <button type="button" onClick={() => setAttempt((n) => n + 1)}>
            Retry
          </button>
        </div>
      ) : (
        <FindingContent runId={runId} data={load.data} />
      )}
    </main>
  );
}
