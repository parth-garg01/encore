import type { CaseRecord, Finding } from "@encore/contracts";
import { blockedCaseText } from "../derive.ts";

const PHASE_TONE: Record<string, string> = { reproduced: "red", blocked: "red", passed: "teal" };

/** What Encore tried in this run, and why Scout chose each case. */
export function Cases({ runId, cases, findings }: { runId: string; cases: CaseRecord[]; findings: Finding[] }) {
  const blocked = cases.filter((c) => c.phase === "blocked");
  return (
    <section aria-labelledby="cases-heading" data-testid="cases">
      <h2 id="cases-heading">Cases</h2>
      {blocked.length > 0 ? (
        <details className="verification">
          <summary>Why {blocked.length === 1 ? "1 case is" : `${blocked.length} cases are`} blocked</summary>
          <ul className="plain">
            {blocked.map((c) => (
              <li key={c.caseId}>{blockedCaseText(c)}</li>
            ))}
          </ul>
        </details>
      ) : null}
      {cases.length === 0 ? (
        <p className="empty">No cases yet.</p>
      ) : (
        <div className="table-scroll">
          <table className="data cases">
            <thead>
              <tr>
                <th scope="col">Case</th>
                <th scope="col">Interrupted at</th>
                <th scope="col">Delivery</th>
                <th scope="col">Result</th>
                <th scope="col">Why Scout chose it</th>
              </tr>
            </thead>
            <tbody>
              {cases.map((c) => {
                const finding = findings.find((f) => f.caseId === c.caseId);
                return (
                  <tr key={c.caseId}>
                    <td>
                      {finding ? (
                        <a href={`#/runs/${encodeURIComponent(runId)}/findings/${encodeURIComponent(finding.findingId)}`}>{c.caseId}</a>
                      ) : (
                        c.caseId
                      )}
                    </td>
                    <td>{c.hook}</td>
                    <td>{c.deliveryPattern}</td>
                    <td className={`status tone-${PHASE_TONE[c.phase] ?? "muted"}`}>{c.phase}</td>
                    <td>{c.reason}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
