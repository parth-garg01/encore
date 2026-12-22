import type { EventRecord } from "@encore/contracts";
import { formatClock, formatElapsed, statusLabel, statusTone } from "../format.ts";

interface Props {
  events: EventRecord[];
  selectedSeq: number | null;
  freshSeqs: ReadonlySet<number>;
  onSelect: (seq: number) => void;
}

/** Accessible, ordered fallback for the timeline: one row per event. */
export function EventList({ events, selectedSeq, freshSeqs, onSelect }: Props) {
  return (
    <section aria-labelledby="events-heading">
      <h2 id="events-heading">All events</h2>
      {events.length === 0 ? (
        <p className="empty">No events recorded yet.</p>
      ) : (
        <ol className="event-list" data-testid="event-list">
          {events.map((e) => (
            <li
              key={e.seq}
              data-testid={`event-row-${e.seq}`}
              className={`${e.seq === selectedSeq ? "selected " : ""}${freshSeqs.has(e.seq) ? "fresh" : ""}`}
              value={e.seq}
            >
              <button type="button" onClick={() => onSelect(e.seq)} aria-current={e.seq === selectedSeq ? "true" : undefined}>
                <span className="seq">#{e.seq}</span>
                <span className="when">
                  {formatClock(e.at)} <span className="muted">(+{formatElapsed(e.elapsedMs)})</span>
                </span>
                <span className="actor">{e.actor}</span>
                <span className="action">{e.action}</span>
                <span className={`status tone-${statusTone(e.status)}`}>{statusLabel(e.status)}</span>
              </button>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
