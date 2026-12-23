import { HOOK_DESCRIPTIONS, compareCodeUnits, finalVerification } from "@encore/contracts";
import type { Candidate, Finding, GateEvidence, ReportRecord } from "@encore/contracts";
import { isVerified, noFindingsText } from "./build.ts";

export const LINKS = {
  event: "https://www.wemakedevs.org/hackathons/nightshift",
  tirion: "https://www.tirioncode.com",
  omega: "https://github.com/future-agi/omega",
} as const;

export const SECTION_TITLES = [
  "What changed overnight",
  "What broke",
  "What was repaired",
  "What needs you",
  "How Encore recovered",
  "Evidence and credits",
] as const;

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

export function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** Only https URLs without whitespace or control characters may become links. */
function isSafeUrl(url: string): boolean {
  // eslint-disable-next-line no-control-regex
  return url.startsWith("https://") && !/[\s\u0000-\u001f\u007f<>"'`()\\]/.test(url);
}

function formatDuration(ms: number): string {
  const total = Math.floor(ms / 1000);
  return `${Math.floor(total / 3600)}h ${Math.floor((total % 3600) / 60)}m ${total % 60}s`;
}

function formatIst(iso: string): string {
  const d = new Date(Date.parse(iso) + 5.5 * 3_600_000);
  return `${d.toISOString().slice(0, 16).replace("T", " ")} IST`;
}

function timestamp(iso: string | null): string {
  return iso === null ? "not finished" : `${iso} (${formatIst(iso)})`;
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------------------
// Document model shared by the Markdown and HTML renderers
// ---------------------------------------------------------------------------

type Inline = string | { code: string } | { strong: string; tone?: "ok" | "warn" } | { link: string; text: string };
type Cell = Inline[];
type Block =
  | { t: "h3"; text: string }
  | { t: "p"; c: Inline[]; cls?: "ok" | "warn" }
  | { t: "ul"; items: Inline[][] }
  | { t: "totals"; rows: [string, number][] }
  | { t: "table"; head: string[]; rows: Cell[][] };

interface Doc {
  title: string;
  partial: boolean;
  headline: string;
  preamble: Block[];
  sections: { title: string; blocks: Block[] }[];
}

function yesNo(b: boolean): string {
  return b ? "yes" : "no";
}

function result(v: boolean | null, truthy: string, falsy: string): string {
  return v === null ? "not recorded" : v ? truthy : falsy;
}

/** The verdicts of the current attempt, then any earlier attempt as history. */
function verificationText(c: Candidate): string {
  const final = finalVerification(c).map((v) => `${v.caseId} ${v.verdict}`);
  const earlier = c.verification
    .map((v, i) => ({ ...v, attempt: v.attempt ?? i + 1 }))
    .filter((v) => v.attempt !== c.attempt)
    .map((v) => `attempt ${v.attempt}: ${v.caseId} ${v.verdict}`);
  const text = final.length === 0 ? "none recorded" : final.join(", ");
  return earlier.length === 0 ? text : `${text} · earlier attempts: ${earlier.join(", ")}`;
}

function findingBlocks(f: Finding): Block[] {
  const hook = f.hook === null ? "none" : `${f.hook} (${HOOK_DESCRIPTIONS[f.hook]})`;
  return [
    { t: "h3", text: `Finding ${f.findingId}` },
    {
      t: "ul",
      items: [
        ["Summary: ", oneLine(f.summary)],
        ["Status: ", f.status],
        ["Hook: ", hook],
        ["Violated invariants: ", f.violatedInvariants.join(", ")],
        [
          "Measured: ",
          `${f.reproductions} ${f.reproductions === 1 ? "reproduction" : "reproductions"} across ${f.reproductionCaseIds.length} ${
            f.reproductionCaseIds.length === 1 ? "case" : "cases"
          }; control run ${f.controlResult}.`,
        ],
        ["Reproduction cases: ", f.reproductionCaseIds.length === 0 ? "none" : f.reproductionCaseIds.join(", ")],
        ["Replay command: ", { code: f.replayCommand }],
        ["Hypothetical impact: ", oneLine(f.businessImpact)],
      ],
    },
  ];
}

function gateInline(g: GateEvidence | null): Inline[] {
  if (g === null) return ["Quality gate: ", { strong: "unverified" }];
  const out: Inline[] = ["Quality gate: ", { strong: g.status, tone: g.status === "passed" ? "ok" : "warn" }];
  if (g.url !== null) out.push(" · ", isSafeUrl(g.url) ? { link: g.url, text: g.url } : g.url);
  else if (g.status === "unavailable" || g.status === "unverified") out.push(` (${g.status})`);
  if (g.detail) out.push(` · ${oneLine(g.detail)}`);
  return out;
}

function candidateBlocks(c: Candidate): Block[] {
  const verified = isVerified(c);
  const items: Inline[][] = [
    ["State: ", verified ? { strong: `${c.state} (verified)`, tone: "ok" } : c.state, ` · attempt ${c.attempt} · finding ${c.findingId}`],
    ["Branch: ", c.branch === null ? "none" : { code: c.branch }],
    ["Candidate SHA: ", c.candidateSha === null ? "none" : { code: c.candidateSha }],
    [
      "Regression test: ",
      c.regressionTest.path === null ? "none" : { code: c.regressionTest.path },
      ` · baseline: ${result(c.regressionTest.failsOnBaseline, "fails (expected)", "passes (unexpected)")}`,
      ` · candidate: ${result(c.regressionTest.passesOnCandidate, "passes", "fails")}`,
    ],
    ["Changed files: ", c.changedFiles.length === 0 ? "none" : c.changedFiles.join(", ")],
    ["Lines changed: ", String(c.linesChanged)],
    ["Patch: ", c.patchPath === null ? "none" : { code: c.patchPath }],
    ["Verification: ", verificationText(c)],
    gateInline(c.gate),
  ];
  if (c.prUrl !== null) items.push(["Pull request: ", isSafeUrl(c.prUrl) ? { link: c.prUrl, text: c.prUrl } : c.prUrl]);
  return [
    { t: "h3", text: `Candidate ${c.candidateId}` },
    { t: "ul", items },
  ];
}

function buildDoc(report: ReportRecord): Doc {
  const t = report.totals;
  const totalsBlock: Block = { t: "totals", rows: Object.entries(t) };

  const changed: Block[] = [
    {
      t: "ul",
      items: [
        ["Run ID: ", { code: report.runId }],
        ["Started: ", timestamp(report.startedAt)],
        ["Ended: ", timestamp(report.endedAt)],
        ["Duration: ", formatDuration(report.activeIntervalMs)],
        ["Source SHA: ", { code: report.sourceSha }],
        ["Model profile: ", report.modelProfile],
        ["Qualifying run: ", yesNo(report.qualifying)],
        ["Cases finished: ", `${t.casesFinished} of ${t.casesPlanned} planned`],
        ["Distinct findings: ", String(t.distinctFindings)],
        ["Failed attempts: ", String(t.failedAttempts)],
      ],
    },
  ];

  const broke: Block[] = report.findings.length === 0 ? [{ t: "p", c: [noFindingsText(t)] }] : report.findings.flatMap(findingBlocks);
  const repaired: Block[] =
    report.candidates.length === 0 ? [{ t: "p", c: ["No repairs were attempted."] }] : report.candidates.flatMap(candidateBlocks);

  const needs: Block[] = [
    { t: "h3", text: "Next actions" },
    { t: "ul", items: report.nextActions.map((a) => [a]) },
  ];
  const rejected = report.candidates.filter((c) => c.policyViolations.length > 0 || c.state === "rejected" || c.state === "needs_human");
  if (rejected.length > 0) {
    needs.push({ t: "h3", text: "Rejected attempts" });
    needs.push({
      t: "ul",
      items: rejected.map((c) => [
        `${c.candidateId} (${c.state}, attempt ${c.attempt}): `,
        c.policyViolations.length === 0
          ? "no policy violations recorded"
          : `policy violations: ${c.policyViolations.map(oneLine).join("; ")}`,
        ...(c.limitations.length > 0 ? [`. Limitations: ${c.limitations.map(oneLine).join("; ")}`] : []),
      ]),
    });
  }
  const notReady = report.capabilities.filter((c) => c.status !== "ready");
  if (notReady.length > 0) {
    needs.push({ t: "h3", text: "Capabilities that are not ready" });
    needs.push({
      t: "ul",
      items: notReady.map((c) => [
        { strong: c.name, tone: "warn" },
        ` is ${c.status}: ${oneLine(c.detail)}`,
        ...(c.fix !== null ? [` Fix: ${oneLine(c.fix)}`] : []),
      ]),
    });
  }
  if (report.partial) {
    needs.push({
      t: "p",
      c: [{ strong: "PARTIAL REPORT:", tone: "warn" }, " the run has not completed, so these totals may still change."],
      cls: "warn",
    });
  }

  const recovered: Block[] = [
    {
      t: "ul",
      items: [
        ["Checkpoints: ", String(t.checkpoints)],
        ["Resumes: ", String(t.resumes)],
        ["Reused operations: ", String(t.reusedOperations)],
        ["Model calls: ", String(t.modelCalls)],
      ],
    },
    t.resumes === 0
      ? { t: "p", c: ["This run was not interrupted. See the separate recovery drill evidence."] }
      : {
          t: "p",
          c: [
            { strong: `Encore resumed ${t.resumes} ${t.resumes === 1 ? "time" : "times"} after an interruption`, tone: "warn" },
            `, reusing ${t.reusedOperations} recorded operations instead of repeating them.`,
          ],
          cls: "warn",
        },
  ];

  const sonar = report.qualityEvidence.flatMap((g) => (g.url !== null ? [g.url] : []));
  const uniqueSonar = [...new Set(sonar)].sort(compareCodeUnits);
  const linkItems: Inline[][] = [
    ["Night Shift event: ", { link: LINKS.event, text: LINKS.event }],
    ["Tirion: ", { link: LINKS.tirion, text: LINKS.tirion }],
    ["Omega: ", { link: LINKS.omega, text: LINKS.omega }],
    ...uniqueSonar.map((u): Inline[] => ["SonarQube analysis: ", isSafeUrl(u) ? { link: u, text: u } : u]),
  ];
  const credits: Block[] = [
    { t: "h3", text: "Evidence" },
    {
      t: "table",
      head: ["Label", "Path", "Digest"],
      rows: report.evidence.map((e): Cell[] => [[e.label], [{ code: e.path }], [e.digest === null ? "none" : { code: e.digest }]]),
    },
    { t: "h3", text: "Credits" },
    { t: "p", c: [report.attribution] },
    { t: "p", c: ["Text attribution only; this does not imply endorsement by Sonar, Future AGI or WeMakeDevs."] },
    { t: "ul", items: linkItems },
  ];

  return {
    title: report.title,
    partial: report.partial,
    headline: report.headline,
    preamble: [{ t: "h3", text: "Totals" }, totalsBlock],
    sections: [
      { title: SECTION_TITLES[0], blocks: changed },
      { title: SECTION_TITLES[1], blocks: broke },
      { title: SECTION_TITLES[2], blocks: repaired },
      { title: SECTION_TITLES[3], blocks: needs },
      { title: SECTION_TITLES[4], blocks: recovered },
      { title: SECTION_TITLES[5], blocks: credits },
    ],
  };
}

const PARTIAL_BANNER = "PARTIAL REPORT: this run has not completed. Totals reflect only what was recorded so far.";

// ---------------------------------------------------------------------------
// JSON
// ---------------------------------------------------------------------------

export function renderJson(report: ReportRecord): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

function mdText(s: string): string {
  return s
    .replace(/\s+/g, " ")
    .replace(/([\\`*_[\]#])/g, "\\$1")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function mdCode(s: string): string {
  const flat = oneLine(s);
  const longest = Math.max(0, ...(flat.match(/`+/g) ?? []).map((m) => m.length));
  const fence = "`".repeat(longest + 1);
  const pad = flat.startsWith("`") || flat.endsWith("`") ? " " : "";
  return `${fence}${pad}${flat}${pad}${fence}`;
}

function mdInline(parts: Inline[]): string {
  return parts
    .map((p) => {
      if (typeof p === "string") return mdText(p);
      if ("code" in p) return mdCode(p.code);
      if ("strong" in p) return `**${mdText(p.strong)}**`;
      return `[${mdText(p.text)}](${p.link})`;
    })
    .join("");
}

function mdCell(parts: Inline[]): string {
  return mdInline(parts).replace(/\|/g, "\\|");
}

function mdBlock(b: Block): string {
  switch (b.t) {
    case "h3":
      return `### ${mdText(b.text)}\n`;
    case "p":
      return `${mdInline(b.c)}\n`;
    case "ul":
      return `${b.items.map((i) => `- ${mdInline(i)}`).join("\n")}\n`;
    case "totals":
      return `| Metric | Value |\n| --- | --- |\n${b.rows.map(([k, v]) => `| ${k} | ${v} |`).join("\n")}\n`;
    case "table":
      return `| ${b.head.join(" | ")} |\n| ${b.head.map(() => "---").join(" | ")} |\n${b.rows.map((r) => `| ${r.map(mdCell).join(" | ")} |`).join("\n")}\n`;
  }
}

export function renderMarkdown(report: ReportRecord): string {
  const doc = buildDoc(report);
  const out: string[] = [`# ${mdText(doc.title)}\n`];
  if (doc.partial) out.push(`> **${PARTIAL_BANNER}**\n`);
  out.push(`${mdText(doc.headline)}\n`);
  for (const b of doc.preamble) out.push(mdBlock(b));
  for (const s of doc.sections) {
    out.push(`## ${s.title}\n`);
    for (const b of s.blocks) out.push(mdBlock(b));
  }
  return `${out.join("\n").trimEnd()}\n`;
}

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

const STYLE = `
:root { color-scheme: light; }
body { margin: 0; background: #faf7f2; color: #1b1f2a; font: 16px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 56rem; margin: 0 auto; padding: 2rem 1.25rem 4rem; }
h1 { font-size: 1.7rem; margin: 0 0 0.5rem; }
h2 { font-size: 1.25rem; margin: 2.2rem 0 0.6rem; border-bottom: 1px solid #d9d2c5; padding-bottom: 0.25rem; }
h3 { font-size: 1.05rem; margin: 1.2rem 0 0.4rem; }
code { font: 0.9em ui-monospace, SFMono-Regular, Menlo, monospace; background: #f0ebe1; padding: 0.1em 0.3em; border-radius: 3px; word-break: break-all; }
table { border-collapse: collapse; width: 100%; margin: 0.5rem 0; }
th, td { text-align: left; padding: 0.3rem 0.6rem; border-bottom: 1px solid #e3ddd0; vertical-align: top; }
a { color: #0f766e; }
.headline { font-size: 1.1rem; font-weight: 600; }
.banner { background: #fff1e6; border-left: 4px solid #e8590c; color: #1b1f2a; padding: 0.6rem 0.9rem; font-weight: 700; }
.ok { color: #0f766e; font-weight: 600; }
.warn { color: #e8590c; font-weight: 600; }
.totals td { font-variant-numeric: tabular-nums; }
`.trim();

function htmlInline(parts: Inline[]): string {
  return parts
    .map((p) => {
      if (typeof p === "string") return escapeHtml(p);
      if ("code" in p) return `<code>${escapeHtml(oneLine(p.code))}</code>`;
      if ("strong" in p)
        return p.tone ? `<strong class="${p.tone}">${escapeHtml(p.strong)}</strong>` : `<strong>${escapeHtml(p.strong)}</strong>`;
      return isSafeUrl(p.link) ? `<a href="${escapeHtml(p.link)}" rel="noopener noreferrer">${escapeHtml(p.text)}</a>` : escapeHtml(p.text);
    })
    .join("");
}

function htmlBlock(b: Block): string {
  switch (b.t) {
    case "h3":
      return `<h3>${escapeHtml(b.text)}</h3>`;
    case "p":
      return `<p${b.cls ? ` class="${b.cls}"` : ""}>${htmlInline(b.c)}</p>`;
    case "ul":
      return `<ul>\n${b.items.map((i) => `<li>${htmlInline(i)}</li>`).join("\n")}\n</ul>`;
    case "totals":
      return `<table class="totals">\n<thead><tr><th>Metric</th><th>Value</th></tr></thead>\n<tbody>\n${b.rows
        .map(([k, v]) => `<tr><th scope="row">${escapeHtml(k)}</th><td data-total="${escapeHtml(k)}">${v}</td></tr>`)
        .join("\n")}\n</tbody>\n</table>`;
    case "table":
      return `<table>\n<thead><tr>${b.head.map((h) => `<th>${escapeHtml(h)}</th>`).join("")}</tr></thead>\n<tbody>\n${b.rows
        .map((r) => `<tr>${r.map((c) => `<td>${htmlInline(c)}</td>`).join("")}</tr>`)
        .join("\n")}\n</tbody>\n</table>`;
  }
}

export function renderHtml(report: ReportRecord): string {
  const doc = buildDoc(report);
  const body: string[] = [`<h1>${escapeHtml(doc.title)}</h1>`];
  if (doc.partial) body.push(`<p class="banner" role="alert">${escapeHtml(PARTIAL_BANNER)}</p>`);
  body.push(`<p class="headline">${escapeHtml(doc.headline)}</p>`);
  for (const b of doc.preamble) body.push(htmlBlock(b));
  for (const s of doc.sections) {
    body.push(`<section>\n<h2>${escapeHtml(s.title)}</h2>\n${s.blocks.map(htmlBlock).join("\n")}\n</section>`);
  }
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(doc.title)}</title>
<style>
${STYLE}
</style>
</head>
<body>
<main>
${body.join("\n")}
</main>
</body>
</html>
`;
}
