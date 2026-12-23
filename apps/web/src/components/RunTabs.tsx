import type { KeyboardEvent, ReactNode } from "react";

const TABS = [
  { id: "timeline", label: "Timeline" },
  { id: "findings", label: "Findings" },
  { id: "cases", label: "Cases" },
  { id: "events", label: "Events" },
  { id: "report", label: "Report and setup" },
] as const;

export type RunTab = (typeof TABS)[number]["id"];

/** Reads the tab from the address. An unknown or missing name opens the timeline. */
export function toRunTab(part: string | undefined): RunTab {
  return TABS.find((t) => t.id === part)?.id ?? "timeline";
}

const tabHref = (runId: string, tab: RunTab): string => `#/runs/${encodeURIComponent(runId)}/${tab}`;

/** Each tab is a link, so it can be shared, reloaded and reached with the browser's back button. */
export function RunTabs({ runId, current, counts }: { runId: string; current: RunTab; counts: Partial<Record<RunTab, number>> }) {
  const onKeyDown = (ev: KeyboardEvent<HTMLElement>): void => {
    const at = TABS.findIndex((t) => t.id === current);
    const next = {
      ArrowRight: (at + 1) % TABS.length,
      ArrowLeft: (at + TABS.length - 1) % TABS.length,
      Home: 0,
      End: TABS.length - 1,
    }[ev.key];
    const target = next === undefined ? undefined : TABS[next];
    if (!target) return;
    ev.preventDefault();
    window.location.hash = tabHref(runId, target.id);
    document.getElementById(`tab-${target.id}`)?.focus();
  };
  return (
    <div className="run-tabs" role="tablist" aria-label="Parts of this run" onKeyDown={onKeyDown}>
      {TABS.map((t) => (
        <a
          key={t.id}
          id={`tab-${t.id}`}
          role="tab"
          href={tabHref(runId, t.id)}
          aria-selected={t.id === current}
          aria-controls={`panel-${t.id}`}
          tabIndex={t.id === current ? 0 : -1}
        >
          {t.label}
          {counts[t.id] === undefined ? null : <span className="count"> {counts[t.id]}</span>}
        </a>
      ))}
    </div>
  );
}

/** Panels stay in the page while hidden, so the timeline keeps its scroll position and the live feed keeps running. */
export function TabPanel({ id, current, children }: { id: RunTab; current: RunTab; children: ReactNode }) {
  return (
    <div className="tab-panel" role="tabpanel" id={`panel-${id}`} aria-labelledby={`tab-${id}`} hidden={id !== current}>
      {children}
    </div>
  );
}
