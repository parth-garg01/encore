import { useMemo, useRef } from "react";
import type { KeyboardEvent } from "react";
import type { EventRecord } from "@encore/contracts";
import { findInterruptions, laneOf } from "../derive.ts";
import type { LaneId } from "../derive.ts";
import { eventLabel, formatTick, statusTone } from "../format.ts";

const LANES: { id: LaneId; label: string }[] = [
  { id: "scout", label: "Scout" },
  { id: "examiner", label: "Examiner" },
  { id: "maintainer", label: "Maintainer" },
  { id: "controller", label: "Controller & lab" },
];

const PAD = 24;
const MIN_GAP = 26;
const MIN_WIDTH = 640;
const TICK_STEPS_MS = [1000, 5000, 10_000, 30_000, 60_000, 300_000, 600_000, 1_800_000, 3_600_000, 10_800_000, 21_600_000];

interface Props {
  events: EventRecord[];
  selectedSeq: number | null;
  freshSeqs: ReadonlySet<number>;
  onSelect: (seq: number) => void;
}

export function Timeline({ events, selectedSeq, freshSeqs, onSelect }: Props) {
  const trackRef = useRef<HTMLDivElement>(null);

  const layout = useMemo(() => {
    const maxElapsed = events.reduce((m, e) => Math.max(m, e.elapsedMs), 0);
    const scale = maxElapsed > 0 ? Math.max(0.02, 900 / maxElapsed) : 0;
    const x = new Map<number, number>();
    const lastX = new Map<LaneId, number>();
    for (const e of events) {
      const lane = laneOf(e.actor);
      const raw = PAD + e.elapsedMs * scale;
      const prev = lastX.get(lane);
      const pos = prev === undefined ? raw : Math.max(raw, prev + MIN_GAP);
      lastX.set(lane, pos);
      x.set(e.seq, pos);
    }
    const maxX = Math.max(PAD, ...x.values());
    const width = Math.max(MIN_WIDTH, maxX + PAD + 40);
    const step = TICK_STEPS_MS.find((s) => s * scale >= 90) ?? TICK_STEPS_MS[TICK_STEPS_MS.length - 1] ?? 1000;
    const ticks: { ms: number; x: number }[] = [];
    if (scale > 0)
      for (let ms = 0; ms <= maxElapsed + step && PAD + ms * scale < width; ms += step) ticks.push({ ms, x: PAD + ms * scale });
    return { x, width, ticks };
  }, [events]);

  const interruptions = useMemo(() => findInterruptions(events), [events]);

  if (events.length === 0) {
    return (
      <section className="timeline" data-testid="timeline" aria-label="Run timeline">
        <p className="empty" role="status">
          No events recorded yet.
        </p>
      </section>
    );
  }

  const move = (from: number, delta: number): void => {
    const idx = events.findIndex((e) => e.seq === from);
    const target = events[idx + delta];
    if (!target) return;
    onSelect(target.seq);
    trackRef.current?.querySelector<HTMLButtonElement>(`[data-seq="${target.seq}"]`)?.focus();
  };

  const onKeyDown = (ev: KeyboardEvent<HTMLButtonElement>, seq: number): void => {
    if (ev.key === "ArrowRight") {
      ev.preventDefault();
      move(seq, 1);
    } else if (ev.key === "ArrowLeft") {
      ev.preventDefault();
      move(seq, -1);
    }
  };

  return (
    <section className="timeline" data-testid="timeline" aria-label="Run timeline">
      <div className="timeline-scroll" role="region" aria-label="Timeline, scrolls horizontally" tabIndex={0}>
        <div className="timeline-canvas" ref={trackRef} style={{ width: `calc(var(--lane-label) + ${layout.width}px)` }}>
          <div className="axis" aria-hidden="true">
            <span className="lane-label">Time since start</span>
            <div className="lane-track">
              {layout.ticks.map((t) => (
                <span key={t.ms} className="tick" style={{ left: t.x }}>
                  {formatTick(t.ms)}
                </span>
              ))}
            </div>
          </div>
          {interruptions.map((it) => {
            const x1 = layout.x.get(it.crashed.seq) ?? PAD;
            const x2 = it.resumed ? (layout.x.get(it.resumed.seq) ?? x1 + 80) : x1 + 120;
            return (
              <div
                key={it.crashed.seq}
                className="interruption"
                data-testid="interruption-marker"
                style={{ left: `calc(var(--lane-label) + ${x1}px)`, width: Math.max(2, x2 - x1) }}
              >
                <span className="interruption-stop">Encore stopped</span>
                {it.resumed ? <span className="interruption-resume">Resumed</span> : null}
              </div>
            );
          })}
          {LANES.map((lane) => (
            <div key={lane.id} className={`lane lane-${lane.id}`} data-testid={`lane-${lane.id}`}>
              <span className="lane-label">{lane.label}</span>
              <div className="lane-track">
                {events
                  .filter((e) => laneOf(e.actor) === lane.id)
                  .map((e) => {
                    const left = layout.x.get(e.seq) ?? PAD;
                    const hook = e.detail["hook"];
                    return (
                      <span key={e.seq} className="dot-wrap" style={{ left }}>
                        <button
                          type="button"
                          className={`dot tone-${statusTone(e.status)}${e.seq === selectedSeq ? " selected" : ""}${freshSeqs.has(e.seq) ? " fresh" : ""}`}
                          data-testid={`event-${e.seq}`}
                          data-seq={e.seq}
                          aria-label={eventLabel(e)}
                          aria-pressed={e.seq === selectedSeq}
                          title={`#${e.seq} ${e.action} (${e.status})`}
                          onClick={() => onSelect(e.seq)}
                          onKeyDown={(ev) => onKeyDown(ev, e.seq)}
                        />
                        {e.action === "worker.stopped" && e.status === "crashed" ? (
                          <span className="dot-label tone-orange">
                            Worker stopped at {typeof hook === "string" ? hook : "unknown hook"}
                          </span>
                        ) : null}
                      </span>
                    );
                  })}
              </div>
            </div>
          ))}
        </div>
      </div>
      <p className="hint">
        Use Tab to focus an event, Enter or Space to select it, and the left and right arrow keys to step through events.
      </p>
    </section>
  );
}
