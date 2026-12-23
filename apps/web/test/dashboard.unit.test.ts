import { createElement } from "react";
import type { ComponentProps, KeyboardEvent, ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiRunResponse } from "@encore/contracts";
import { FIXTURE_CASE_ID, FIXTURE_FINDING_ID, FIXTURE_RUN_ID as RUN, createFixtureState } from "../dev/fixture-data.ts";
import { App, RunView, parseRoute } from "../src/App.tsx";
import { FindingContent } from "../src/components/FindingView.tsx";
import { RunTabs, TabPanel, toRunTab } from "../src/components/RunTabs.tsx";
import type { RunTab } from "../src/components/RunTabs.tsx";

const TABS: RunTab[] = ["timeline", "findings", "cases", "events", "report"];
const state = createFixtureState();
const events = state.eventsOf(RUN);
const detail = state.runDetail(RUN);
const findingData = state.finding(RUN, FIXTURE_FINDING_ID);
const [finding] = detail?.findings ?? [];
const [reproduced] = detail?.cases ?? [];
const [capability] = detail?.capabilities ?? [];
if (!detail || !findingData || !finding || !reproduced || !capability) throw new Error("the fixture run is incomplete");
const run: ApiRunResponse = detail;

afterEach(() => vi.unstubAllGlobals());

/** The opening tags of one element type, in page order. */
const tags = (html: string, name: string): string[] => html.match(new RegExp(`<${name}\\b[^>]*>`, "g")) ?? [];
const textOf = (html: string): string => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
const cellsOf = (html: string): string[][] =>
  [...html.matchAll(/<tr>(.*?)<\/tr>/g)].map(([, row = ""]) =>
    [...row.matchAll(/<td[^>]*>(.*?)<\/td>/g)].map((m) => textOf(m[1] ?? "").trim()),
  );

function view(data: Partial<ApiRunResponse> = {}, over: Partial<ComponentProps<typeof RunView>> = {}): string {
  const props = {
    tab: "timeline",
    events,
    connection: "historical",
    selectedSeq: null,
    fresh: new Set<number>(),
    onSelect: () => undefined,
  } as const;
  return renderToStaticMarkup(createElement(RunView, { ...props, data: { ...run, ...data }, ...over }));
}

describe("the address of a page", () => {
  it.each([
    ["", { name: "overview", runId: null, tab: "timeline" }],
    ["#/about", { name: "about" }],
    [`#/runs/${RUN}`, { name: "overview", runId: RUN, tab: "timeline" }],
    [`#/runs/${RUN}/cases`, { name: "overview", runId: RUN, tab: "cases" }],
    [`#/runs/${RUN}/findings`, { name: "overview", runId: RUN, tab: "findings" }],
    [`#/runs/${RUN}/unknown`, { name: "overview", runId: RUN, tab: "timeline" }],
    [`#/runs/${RUN}/findings/fnd_1`, { name: "finding", runId: RUN, findingId: "fnd_1" }],
    ["#/runs/%E0%A4%A", { name: "overview", runId: "%E0%A4%A", tab: "timeline" }],
  ])("%j", (hash, route) => {
    expect(parseRoute(hash)).toEqual(route);
  });

  it("opens the page that the address names", () => {
    const page = (hash: string): string => {
      vi.stubGlobal("window", { location: { hash } });
      return renderToStaticMarkup(createElement(App));
    };
    expect(page(`#/runs/${RUN}/cases`)).toContain("Loading runs…");
    const about = page("#/about");
    expect(tags(about, "a").find((t) => t.includes('href="#/about"'))).toContain('aria-current="page"');
    const loading = page(`#/runs/${RUN}/findings/${FIXTURE_FINDING_ID}`);
    expect(loading).toContain("Loading finding…");
    expect(loading).toContain(`href="#/runs/${RUN}/findings"`);
  });
});

describe("the tabs of a run", () => {
  const tabs = (current: RunTab) => RunTabs({ runId: RUN, current, counts: { cases: 0, events: 12 } });

  it.each(TABS)("%s is the only selected tab and the only one in the tab order", (current) => {
    expect(toRunTab(current)).toBe(current);
    const links = tags(renderToStaticMarkup(tabs(current)), "a");
    expect(links.map((t) => /href="([^"]*)"/.exec(t)?.[1])).toEqual(TABS.map((t) => `#/runs/${RUN}/${t}`));
    expect(links.map((t) => t.includes('aria-selected="true"'))).toEqual(TABS.map((t) => t === current));
    expect(links.map((t) => t.includes('tabindex="0"'))).toEqual(TABS.map((t) => t === current));
  });

  it("shows a count of zero, but nothing for a tab without a count", () => {
    const text = textOf(renderToStaticMarkup(tabs("timeline")));
    expect(text).toMatch(/Timeline Findings Cases 0 Events 12 Report and setup/);
  });

  it.each<[string, RunTab, RunTab | null]>([
    ["ArrowRight", "timeline", "findings"],
    ["ArrowRight", "report", "timeline"],
    ["ArrowLeft", "timeline", "report"],
    ["ArrowLeft", "cases", "findings"],
    ["Home", "events", "timeline"],
    ["End", "timeline", "report"],
    ["Enter", "cases", null],
    ["a", "cases", null],
  ])("%s on %s opens %s", (key, current, target) => {
    const location = { hash: "unchanged" };
    const focused: string[] = [];
    vi.stubGlobal("window", { location });
    vi.stubGlobal("document", { getElementById: (id: string) => ({ focus: () => focused.push(id) }) });
    const preventDefault = vi.fn();
    const list = tabs(current) as ReactElement<{ onKeyDown: (ev: KeyboardEvent<HTMLElement>) => void }>;
    list.props.onKeyDown({ key, preventDefault } as unknown as KeyboardEvent<HTMLElement>);
    expect(location.hash).toBe(target ? `#/runs/${RUN}/${target}` : "unchanged");
    expect(focused).toEqual(target ? [`tab-${target}`] : []);
    expect(preventDefault).toHaveBeenCalledTimes(target ? 1 : 0);
  });

  it("keeps a hidden panel in the page", () => {
    const panel = (current: RunTab): string => renderToStaticMarkup(createElement(TabPanel, { id: "cases", current, children: "content" }));
    expect(panel("cases")).toBe('<div class="tab-panel" role="tabpanel" id="panel-cases" aria-labelledby="tab-cases">content</div>');
    expect(panel("events")).toMatch(/ hidden="">content/);
  });
});

describe("the page of a run", () => {
  it.each(TABS)("shows only the %s panel", (tab) => {
    const panels = tags(view({}, { tab }), "div").filter((t) => t.includes('role="tabpanel"'));
    expect(panels.filter((t) => !t.includes("hidden")).map((t) => /id="([^"]*)"/.exec(t)?.[1])).toEqual([`panel-${tab}`]);
    expect(panels).toHaveLength(TABS.length);
  });

  it("counts the findings, cases and events, and links the open decisions", () => {
    const html = view();
    expect(textOf(html)).toContain(`Findings 1 Cases 1 Events ${events.length} `);
    expect(html).toContain(`<a href="#/runs/${RUN}/findings" data-testid="decision-count">1 outstanding</a>`);
    expect(html).not.toContain('data-testid="blocked"');
    expect(html).not.toContain('role="alert"');
  });

  it("shows the selected event in the tab that is open, and only once", () => {
    const seq = events[2]?.seq ?? 0;
    for (const tab of ["timeline", "events"] as const) expect(view({}, { tab, selectedSeq: seq }).split(`Event #${seq}: `)).toHaveLength(2);
    expect(view({}, { tab: "cases", selectedSeq: seq })).not.toContain(`Event #${seq}: `);
  });

  const blockedCase = (id: string) => ({ ...reproduced, caseId: id, phase: "blocked" as const });
  const blockedCap = { ...capability, name: "tirion", status: "blocked" as const };
  it.each([
    ["one case", [blockedCase("case_b1")], [], "Blocked: 1 case "],
    ["two cases", [blockedCase("case_b1"), blockedCase("case_b2")], [], "Blocked: 2 cases "],
    ["a capability", [], [blockedCap], "Blocked: tirion "],
    ["both", [blockedCase("case_b1")], [blockedCap], "Blocked: 1 case and tirion "],
  ])("links what is blocked: %s", (_, cases, capabilities, text) => {
    const banner = /<p[^>]*data-testid="blocked">.*?<\/p>/.exec(view({ cases, capabilities }))?.[0] ?? "";
    expect(textOf(banner).trim()).toBe(text.trim());
    expect(banner.includes(`href="#/runs/${RUN}/cases"`)).toBe(cases.length > 0);
    expect(banner.includes(`href="#/runs/${RUN}/report"`)).toBe(capabilities.length > 0);
  });

  it("warns when the live feed is lost", () => {
    expect(view({}, { connection: "disconnected" })).toMatch(/role="alert">Disconnected/);
  });

  it("works before the first event, case and finding", () => {
    const html = view({ cases: [], findings: [], candidates: [], capabilities: [] }, { events: [], tab: "cases" });
    expect(html).toContain("No cases yet.");
    expect(html).toContain("0 outstanding");
    expect(html).not.toContain("<table");
  });
});

describe("the list of cases", () => {
  it("gives the result and reason of each case, and links only a case with a finding", () => {
    const cases = [
      reproduced,
      { ...reproduced, caseId: "case_ok", phase: "passed" as const },
      { ...reproduced, caseId: "case_new", phase: "exercising" as const },
    ];
    const html = view({ cases }, { tab: "cases" });
    const rows = cellsOf(/data-testid="cases">.*?<\/section>/.exec(html)?.[0] ?? "").filter((r) => r.length > 0);
    expect(rows).toEqual(cases.map((c) => [c.caseId, "H2", "single", c.phase, reproduced.reason]));
    expect(html).toContain(`<a href="#/runs/${RUN}/findings/${FIXTURE_FINDING_ID}">${FIXTURE_CASE_ID}</a>`);
    expect(html).not.toMatch(/<a [^>]*>case_(ok|new)</);
    for (const [phase, tone] of [
      ["reproduced", "red"],
      ["passed", "teal"],
      ["exercising", "muted"],
    ] as const)
      expect(html).toContain(`<td class="status tone-${tone}">${phase}</td>`);
    expect(html).not.toContain("blocked</summary>");
  });

  it.each([
    [["case_b1"], "Why 1 case is blocked"],
    [["case_b1", "case_b2"], "Why 2 cases are blocked"],
  ])("explains blocked cases: %j", (ids, summary) => {
    const html = view({ cases: ids.map((caseId) => ({ ...reproduced, caseId, phase: "blocked" as const })) }, { tab: "cases" });
    const details = /<details class="verification"><summary>Why.*?<\/details>/.exec(html)?.[0] ?? "";
    expect(textOf(details)).toContain(summary);
    expect(tags(details, "li")).toHaveLength(ids.length);
  });
});

describe("the finding page", () => {
  it("lists the orders by code unit, with the state before and after the fix", () => {
    const [baseline, candidate] = findingData.observations;
    if (!baseline || !candidate) throw new Error("the fixture finding has no replay");
    const [count] = baseline.counts;
    if (!count) throw new Error("the fixture observation has no counts");
    const counts = ["b", "A", "a", "B"].map((orderId) => ({ ...count, orderId }));
    const data = { ...findingData, observations: [{ ...baseline, counts }, candidate] };
    const html = renderToStaticMarkup(createElement(FindingContent, { runId: RUN, data }));
    const rows = cellsOf(/data-testid="before-after">.*?<\/table>/.exec(html)?.[0] ?? "").filter((r) => r.length > 0);
    expect(rows.map((r) => r.slice(0, 3))).toEqual([
      ["A", "Before (baseline)", "2"],
      ["A", "After (candidate)", "1"],
      ["B", "Before (baseline)", "2"],
      ["B", "After (candidate)", "1"],
      ["a", "Before (baseline)", "2"],
      ["b", "Before (baseline)", "2"],
    ]);
  });
});
