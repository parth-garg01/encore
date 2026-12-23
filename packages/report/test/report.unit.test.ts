import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ATTRIBUTION } from "@encore/contracts";
import type { Candidate, CaseRecord, ReportRecord, RunSnapshot } from "@encore/contracts";
import {
  buildReport,
  businessTotals,
  escapeHtml,
  LINKS,
  parseFormats,
  renderHtml,
  renderJson,
  renderMarkdown,
  SECTION_TITLES,
  writeReportAtomic,
} from "../src/index.ts";
import {
  allClearSnapshot,
  defectSnapshot,
  emptySnapshot,
  fixtureSnapshot,
  makeCandidate,
  makeCase,
  makeFinding,
  makeGate,
  makeObservation,
  partialSnapshot,
} from "./fixtures.ts";

const tmpDirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), "encore-report-"));
  tmpDirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

function mdTotals(md: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of md.matchAll(/^\| (\w+) \| (\d+) \|$/gm)) out[m[1] as string] = Number(m[2]);
  return out;
}
function htmlTotals(html: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of html.matchAll(/data-total="(\w+)">(\d+)</g)) out[m[1] as string] = Number(m[2]);
  return out;
}

describe("totals", () => {
  it("empty run: every total is 0 and the empty state is explicit", () => {
    const r = buildReport(emptySnapshot());
    expect(Object.values(r.totals).every((v) => v === 0)).toBe(true);
    expect(r.headline).toBe("No cases ran in this run, so there is nothing to report yet.");
    expect(renderMarkdown(r)).toContain("No cases ran, so nothing was checked.");
    expect(renderMarkdown(r)).toContain("No repairs were attempted.");
    expect(renderHtml(r)).toContain("No cases ran, so nothing was checked.");
    expect(r.nextActions).toEqual(["No action needed."]);
  });

  it("all-clear run", () => {
    const r = buildReport(allClearSnapshot());
    expect(r.totals).toMatchObject({
      casesPlanned: 3,
      casesFinished: 3,
      casesPassed: 3,
      casesReproduced: 0,
      failedAttempts: 0,
      distinctFindings: 0,
    });
    expect(r.totals.modelCalls).toBe(9);
    expect(r.headline).toBe("Encore finished 3 cases and found no defects.");
    expect(r.partial).toBe(false);
    expect(r.qualifying).toBe(true);
    expect(r.at).toBe(r.endedAt);
  });

  describe("cases without a valid result (D-016)", () => {
    const reportOf = (...phases: CaseRecord["phase"][]) =>
      buildReport({ ...allClearSnapshot(), observations: [], cases: phases.map((phase, i) => makeCase(i + 1, phase)) });
    const formats = (r: ReportRecord) => [renderJson(r), renderMarkdown(r), renderHtml(r)];

    it.each([
      ["blocked", ["blocked", "blocked"], "2 of 2 planned cases, but none gave a valid result (2 blocked, 0 inconclusive)"],
      [
        "blocked and inconclusive",
        ["blocked", "inconclusive"],
        "2 of 2 planned cases, but none gave a valid result (1 blocked, 1 inconclusive)",
      ],
    ] as const)("a run with only %s cases never claims there are no defects", (_name, phases, text) => {
      const r = reportOf(...phases);
      expect(r.headline).toBe(`Encore finished ${text}, so this run cannot rule out defects.`);
      expect(r.nextActions).toEqual(["Find out why 2 cases gave no valid result, then run them again."]);
      for (const out of formats(r)) {
        expect(out).toContain(r.headline);
        expect(out).not.toMatch(/no defects/i);
      }
      for (const out of [renderMarkdown(r), renderHtml(r)])
        expect(out).toContain("No case gave a valid result, so defects cannot be ruled out.");
    });

    it("limits the claim to the cases that passed", () => {
      const r = reportOf("passed", "passed", "blocked", "exercising");
      expect(r.headline).toBe(
        "Encore finished 3 of 4 planned cases; 2 gave a valid result and showed no defects (1 blocked, 0 inconclusive).",
      );
      for (const out of [renderMarkdown(r), renderHtml(r)])
        expect(out).toContain("No defects were found in the 2 cases that gave a valid result. 1 case gave none.");
    });

    it("makes no claim before the first case finishes", () => {
      const r = reportOf("exercising");
      expect(r.headline).toBe("Encore finished 0 of 1 planned cases, so there is no result yet.");
      for (const out of formats(r)) expect(out).not.toMatch(/no defects/i);
    });

    it("does not say no defects when attempts failed without a finding", () => {
      const r = buildReport({ ...allClearSnapshot(), observations: [makeObservation(1, "fail")] });
      for (const out of formats(r)) expect(out).not.toMatch(/no defects/i);
    });
  });

  it("defect run: arithmetic, failed attempts counted apart from distinct findings", () => {
    const r = buildReport(defectSnapshot());
    expect(r.totals).toEqual({
      casesPlanned: 6,
      casesFinished: 5,
      casesReproduced: 2,
      casesPassed: 1,
      casesInconclusive: 1,
      casesBlocked: 1,
      failedAttempts: 3,
      distinctFindings: 2,
      verifiedRepairs: 1,
      rejectedRepairs: 1,
      unresolvedFailures: 1,
      modelCalls: 42,
      checkpoints: 2,
      resumes: 1,
      reusedOperations: 5,
    });
    expect(r.totals.failedAttempts).not.toBe(r.totals.distinctFindings);
    expect(r.headline).toContain("found 2 distinct defects (3 failed attempts); 1 repair is ready for review.");
    expect(r.findings.map((f) => f.findingId)).toEqual([...r.findings.map((f) => f.findingId)].sort());
    expect(r.activeIntervalMs).toBe(Date.parse("2026-12-21T18:30:15Z") - Date.parse("2026-12-21T12:00:00Z"));
  });

  it("verified repairs require a passed gate", () => {
    const s = defectSnapshot();
    s.candidates = s.candidates.map((c) =>
      c.state === "ready_for_review" ? { ...c, gate: makeGate({ status: "unverified", url: null }) } : c,
    );
    const r = buildReport(s);
    expect(r.totals.verifiedRepairs).toBe(0);
    expect(r.totals.unresolvedFailures).toBe(2);
    expect(
      r.nextActions.some((a) => a.startsWith("Quality gate for cand_20261221T130000Z_cccc01 is unverified: do not treat it as approved.")),
    ).toBe(true);
    expect(r.nextActions.some((a) => a.startsWith("Review candidate"))).toBe(false);
    // a null gate is also not verified
    s.candidates = s.candidates.map((c) => (c.state === "ready_for_review" ? { ...c, gate: null } : c));
    expect(buildReport(s).totals.verifiedRepairs).toBe(0);
    // failing verification is not verified either
    const s2 = defectSnapshot();
    s2.candidates = s2.candidates.map((c) =>
      c.state === "ready_for_review" ? { ...c, verification: [{ caseId: "case_0001", verdict: "fail" as const }] } : c,
    );
    expect(buildReport(s2).totals.verifiedRepairs).toBe(0);
  });

  it.each([
    ["with attempt numbers", { attempt: 1 }, { attempt: 2 }],
    ["in an old record", {}, {}],
  ])("counts a repair that passes on its second attempt and shows the failed one, %s (D-024)", (_name, first, second) => {
    const s = defectSnapshot();
    const verification = [
      { caseId: "case_0001", ...first, verdict: "fail" as const },
      { caseId: "case_0001", ...second, verdict: "pass" as const },
    ];
    s.candidates = s.candidates.map((c) => (c.state === "ready_for_review" ? { ...c, attempt: 2, verification } : c));
    const r = buildReport(s);
    expect(r.totals.verifiedRepairs).toBe(1);
    expect(r.headline).toContain("1 repair is ready for review.");
    for (const text of [renderMarkdown(r), renderHtml(r)]) {
      expect(text).toContain("(verified)");
      expect(text.replaceAll("\\", "")).toContain("Verification: case_0001 pass · earlier attempts: attempt 1: case_0001 fail");
    }
  });

  it("does not count a repair when only its first attempt passed or a final replay failed (D-024)", () => {
    const s = defectSnapshot();
    const total = (...verification: Candidate["verification"]) => {
      const candidates = s.candidates.map((c) => (c.state === "ready_for_review" ? { ...c, attempt: 2, verification } : c));
      return buildReport({ ...s, candidates }).totals.verifiedRepairs;
    };
    expect(total({ caseId: "case_0001", attempt: 1, verdict: "pass" })).toBe(0);
    expect(total({ caseId: "case_0001", attempt: 2, verdict: "pass" }, { caseId: "case_0002", attempt: 2, verdict: "inconclusive" })).toBe(
      0,
    );
  });

  it("shortens long text in the next actions and keeps it in full elsewhere (D-023)", () => {
    const s = defectSnapshot();
    const long = (label: string, n = 500) => `${label} `.padEnd(n, "x");
    const limitation = long("limitation");
    const violation = long("violation", 900);
    s.candidates = [
      ...s.candidates.map((c) => (c.state === "rejected" ? { ...c, limitations: [limitation] } : { ...c, branch: long("branch", 700) })),
      makeCandidate("cand_20261221T132000Z_eeee03", "fnd_20261221T120500Z_aaaa01", {
        state: "needs_human",
        policyViolations: [violation],
      }),
    ];
    s.capabilities = [{ name: long("capability", 300), status: "unavailable", detail: "d", fix: long("fix") }];
    const r = buildReport(s);
    for (const start of [
      "Inspect rejected repair cand_20261221T131000Z_dddd02: limitation x",
      "Inspect rejected repair cand_20261221T132000Z_eeee03: violation x",
      "Enable capability x",
      "Review candidate",
    ]) {
      const action = r.nextActions.find((a) => a.startsWith(start));
      expect(action?.length, start).toBeLessThanOrEqual(500);
      expect(action, start).toMatch(/\.\.\.$/);
    }
    for (const out of [renderJson(r), renderMarkdown(r), renderHtml(r)])
      for (const full of [limitation, violation, long("fix"), long("branch", 700)]) expect(out).toContain(full);
  });

  it("never cuts a shortened action inside a character (D-023)", () => {
    for (const pad of [0, 1]) {
      const s = defectSnapshot();
      s.candidates = s.candidates.map((c) =>
        c.state === "rejected" ? { ...c, limitations: ["x".repeat(pad) + "\u{1F4B3}".repeat(249)] } : c,
      );
      const action = buildReport(s).nextActions.find((a) => a.startsWith("Inspect")) ?? "";
      expect(action).toMatch(/\.\.\.$/);
      expect(action.isWellFormed()).toBe(true);
    }
  });

  it("next actions for the defect run", () => {
    const r = buildReport(defectSnapshot());
    expect(r.nextActions).toContain(
      "Review candidate cand_20261221T130000Z_cccc01 on branch encore/fix-1 (bbbbbbb) for fnd_20261221T120500Z_aaaa01.",
    );
    expect(r.nextActions).toContain("Inspect rejected repair cand_20261221T131000Z_dddd02: Touched a file outside the editable paths.");
    expect(r.nextActions).toContain("Enable sonarqube: Set SONAR_TOKEN in .env.");
  });

  it("open findings without candidates need a decision", () => {
    const s = allClearSnapshot();
    s.findings = [makeFinding("fnd_20261221T120500Z_open01", "checkout:h1:x:single", { status: "open" })];
    expect(buildReport(s).nextActions).toEqual(["Decide how to repair fnd_20261221T120500Z_open01."]);
  });

  it("evidence keeps only relative paths and takes digests only when valid", () => {
    const s = defectSnapshot();
    s.findings = [
      makeFinding("fnd_20261221T120500Z_aaaa01", "checkout:h2:x:single", {
        evidencePaths: ["/etc/passwd", "../x", "a/../b", "ok/obs.json"],
      }),
    ];
    s.candidates = [makeCandidate("cand_20261221T130000Z_cccc01", "fnd_20261221T120500Z_aaaa01", { patchPath: "/abs/p.patch" })];
    const r = buildReport(s);
    const paths = r.evidence.map((e) => e.path);
    expect(paths).toEqual(["events.jsonl", "manifest.json", "ok/obs.json", "checkpoints/gen-1.json", "checkpoints/gen-2.json"]);
    expect(r.evidence.find((e) => e.path === "checkpoints/gen-1.json")?.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(r.evidence.find((e) => e.path === "checkpoints/gen-2.json")?.digest).toBeNull();
    const withPatch = buildReport(defectSnapshot());
    expect(withPatch.evidence.find((e) => e.label === "Patch for cand_20261221T130000Z_cccc01")?.digest).toMatch(/^sha256:/);
  });

  it("quality evidence de-duplicates gate and history", () => {
    const s = defectSnapshot();
    s.candidates = s.candidates.map((c) =>
      c.state === "ready_for_review"
        ? { ...c, gateHistory: [c.gate!, makeGate({ status: "failed", checkedAt: "2026-12-21T16:00:00Z" })] }
        : c,
    );
    expect(buildReport(s).qualityEvidence.map((g) => g.status)).toEqual(["passed", "failed"]);
  });
});

describe("meta, partial and fixture handling", () => {
  it("partial run is flagged, uses the last event time and the max elapsedMs", () => {
    const r = buildReport(partialSnapshot());
    expect(r.partial).toBe(true);
    expect(r.endedAt).toBeNull();
    expect(r.activeIntervalMs).toBe(9000);
    expect(r.at).toBe("2026-12-21T12:02:00Z");
    expect(r.headline.endsWith("This report is partial.")).toBe(true);
    expect(r.nextActions).toContain("Resume or finish the run before relying on these totals.");
    expect(renderMarkdown(r)).toContain("PARTIAL REPORT");
    expect(renderHtml(r)).toContain("PARTIAL REPORT");
    expect(renderMarkdown(buildReport(allClearSnapshot()))).not.toContain("PARTIAL REPORT");
    expect(renderHtml(buildReport(allClearSnapshot()))).not.toContain("PARTIAL REPORT");
  });

  it("fixture events make the report non-qualifying and are ignored for derived values", () => {
    const r = buildReport(fixtureSnapshot());
    expect(r.qualifying).toBe(false);
    expect(r.headline.startsWith("[fixture] ")).toBe(true);
    const partial = partialSnapshot();
    partial.events = [...partial.events, { ...partial.events[0]!, seq: 3, elapsedMs: 99999, fixture: true }];
    expect(buildReport(partial).activeIntervalMs).toBe(9000);
  });

  it("is a pure function: same snapshot, same output", () => {
    expect(renderJson(buildReport(defectSnapshot()))).toBe(renderJson(buildReport(defectSnapshot())));
    expect(renderJson(buildReport(defectSnapshot())).endsWith("}\n")).toBe(true);
  });
});

const SNAPSHOTS: [string, () => RunSnapshot][] = [
  ["empty", emptySnapshot],
  ["all-clear", allClearSnapshot],
  ["defect", defectSnapshot],
  ["partial", partialSnapshot],
  ["fixture", fixtureSnapshot],
];

describe.each(SNAPSHOTS)("rendering: %s", (_name, make) => {
  const report = buildReport(make());
  const md = renderMarkdown(report);
  const html = renderHtml(report);

  it("T23: totals in md and html equal the JSON totals exactly", () => {
    const json = JSON.parse(renderJson(report)) as ReportRecord;
    expect(mdTotals(md)).toEqual(json.totals);
    expect(htmlTotals(html)).toEqual(json.totals);
    expect(businessTotals(report)).toEqual(json.totals);
  });

  it("T23: evidence paths and digests in md and html equal the JSON evidence exactly", () => {
    const json = JSON.parse(renderJson(report)) as ReportRecord;
    expect(json.evidence.length).toBeGreaterThan(0);
    const expected = json.evidence.map((e) => [e.label, e.path, e.digest ?? "none"]);
    const mdRows = md
      .split("\n")
      .filter((line) => line.startsWith("| "))
      .map((line) =>
        line
          .split("|")
          .slice(1, -1)
          .map((cell) => cell.trim().replace(/`|\\(?=[^\w\s])|\\(?=_)/g, "")),
      )
      .filter((cells) => cells.length === 3)
      .slice(-expected.length);
    const htmlRows = [...html.matchAll(/<tr>(.*?)<\/tr>/gs)]
      .map((row) => [...(row[1] ?? "").matchAll(/<td[^>]*>(.*?)<\/td>/gs)].map((cell) => (cell[1] ?? "").replace(/<[^>]+>/g, "")))
      .filter((cells) => cells.length === 3)
      .slice(-expected.length);
    expect(mdRows).toEqual(expected);
    expect(htmlRows).toEqual(expected);
  });

  it("sections appear in order in md and html", () => {
    let last = -1;
    for (const title of SECTION_TITLES) {
      const i = md.indexOf(`## ${title}\n`);
      expect(i).toBeGreaterThan(last);
      last = i;
    }
    last = -1;
    for (const title of SECTION_TITLES) {
      const i = html.indexOf(`<h2>${title}</h2>`);
      expect(i).toBeGreaterThan(last);
      last = i;
    }
    expect([...md.matchAll(/^## (.+)$/gm)].map((m) => m[1])).toEqual([...SECTION_TITLES]);
  });

  it("claims no savings and carries attribution in all formats", () => {
    expect(md).not.toMatch(/saved|₹\s*\d+ saved/i);
    expect(html).not.toMatch(/saved|₹\s*\d+ saved/i);
    expect(renderJson(report)).toContain(ATTRIBUTION);
    expect(md).toContain(ATTRIBUTION);
    expect(html).toContain(escapeHtml(ATTRIBUTION));
    expect(md).toContain("does not imply endorsement by Sonar, Future AGI or WeMakeDevs");
    expect(html).toContain("does not imply endorsement by Sonar, Future AGI or WeMakeDevs");
    for (const url of Object.values(LINKS)) {
      expect(md).toContain(url);
      expect(html).toContain(`href="${url}"`);
    }
  });

  it("html is self-contained", () => {
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain('<meta charset="utf-8">');
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<link\b/i);
    expect(html).not.toMatch(/<[^>]*\ssrc=/i);
    const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1] as string);
    for (const h of hrefs) expect(h.startsWith("https://")).toBe(true);
    expect(html).not.toMatch(/url\(|@import/);
  });
});

describe("content", () => {
  it("renders findings, candidates and times for a defect run", () => {
    const r = buildReport(defectSnapshot());
    const md = renderMarkdown(r);
    expect(md).toContain("2026-12-21T12:00:00Z (2026-12-21 17:30 IST)");
    expect(md).toContain("6h 30m 15s");
    expect(md).toContain("Hypothetical impact: A customer could be charged twice for one order.");
    expect(md).toContain("Measured: 2 reproductions");
    expect(md).toContain("`npx encore replay --finding fnd_20261221T120500Z_aaaa01`");
    expect(md).toContain("test/idempotency.test.ts");
    expect(md).toContain("**passed**");
    expect(md).toContain("unverified"); // rejected candidate without a gate
    expect(md).toContain("edited protected path src/payments.ts");
    expect(md).toContain("sonarqube");
    expect(md).toContain("https://sonarcloud.io/summary/new_code");
    expect(md).toContain("Resumes: 1");
    expect(md).not.toContain("This run was not interrupted");
    expect(md).toContain("patches/fix-1.patch");
    const html = renderHtml(r);
    expect(html).toContain('class="ok"');
    expect(html).toContain("Hypothetical impact: ");
  });

  it("says the run was not interrupted when resumes is 0", () => {
    const md = renderMarkdown(buildReport(allClearSnapshot()));
    expect(md).toContain("This run was not interrupted. See the separate recovery drill evidence.");
  });
});

describe("escaping", () => {
  const xss = `<script>alert(1)</script> and "><img src=x onerror=alert(1)>`;
  const s = defectSnapshot();
  s.findings = s.findings.map((f, i) => (i === 0 ? { ...f, summary: xss } : f));
  s.candidates = s.candidates.map((c) =>
    c.state === "ready_for_review" ? { ...c, gate: makeGate({ url: "javascript:alert(1)", status: "passed" }) } : c,
  );
  const report = buildReport(s);
  const html = renderHtml(report);
  const md = renderMarkdown(report);

  it("escapes html in findings and never emits a script tag", () => {
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&quot;&gt;&lt;img");
  });

  it("escapes markdown-significant characters", () => {
    expect(md).not.toContain("<script>");
    expect(md).not.toContain("<img");
  });

  it("does not turn a javascript: URL into a link", () => {
    expect(html).not.toMatch(/href="javascript:/i);
    expect(html).toContain("javascript:alert(1)");
    expect(md).not.toMatch(/\]\(javascript:/i);
  });

  it("escapeHtml covers & < > \" '", () => {
    expect(escapeHtml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&#39;");
  });

  it("escapes pipes in markdown table cells", () => {
    const s2 = allClearSnapshot();
    s2.findings = [makeFinding("fnd_20261221T120500Z_pipe01", "checkout:h1:x:single", { evidencePaths: ["a|b\nc.json"] })];
    const md2 = renderMarkdown(buildReport(s2));
    expect(md2).toContain("a\\|b c.json");
  });
});

describe("writeReportAtomic", () => {
  it("writes all requested formats, leaves no tmp files and is byte-identical on regeneration", () => {
    const dir = tmp();
    const report = buildReport(defectSnapshot());
    const written = writeReportAtomic(dir, report, ["html", "md", "json"]);
    expect(written.map((p) => path.basename(p))).toEqual(["report.html", "report.md", "report.json"]);
    expect(written.every((p) => path.isAbsolute(p))).toBe(true);
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    const first = written.map((p) => readFileSync(p, "utf8"));
    const again = writeReportAtomic(dir, buildReport(defectSnapshot()), ["html", "md", "json"]);
    expect(again.map((p) => readFileSync(p, "utf8"))).toEqual(first);
    expect(readdirSync(dir).sort()).toEqual(["report.html", "report.json", "report.md"]);
    expect(first[2]).toBe(renderJson(report));
  });

  it("writes only the requested formats", () => {
    const dir = tmp();
    writeReportAtomic(dir, buildReport(emptySnapshot()), ["json"]);
    expect(readdirSync(dir)).toEqual(["report.json"]);
  });
});

describe("parseFormats", () => {
  it("parses and validates", () => {
    expect(parseFormats("html,md,json")).toEqual(["html", "md", "json"]);
    expect(parseFormats(" MD , md ")).toEqual(["md"]);
  });
  it("rejects unknown and empty formats", () => {
    expect(() => parseFormats("pdf")).toThrow(/unknown report format/);
    expect(() => parseFormats("md,pdf")).toThrow();
    expect(() => parseFormats("")).toThrow();
  });
});
