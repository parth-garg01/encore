import type { Candidate, Invariant, ReportRecord, RunSnapshot } from "@encore/contracts";
import { isVerified } from "./build.ts";
import { escapeHtml } from "./render.ts";

/**
 * The one-page handover: what a person reads first, before the full report. Plain code writes every
 * sentence from the saved run, so the note cannot claim more than the evidence shows.
 */
export interface MorningNote {
  runId: string;
  partial: boolean;
  /** Fixture data is never presented as a real night. */
  fixture: boolean;
  greeting: string;
  lead: string;
  broke: string[];
  fixed: string[];
  /** What Encore itself got wrong or could not finish. Never empty without saying so. */
  wentWrong: string[];
  needsYou: string[];
  patches: { finding: string; what: string; path: string; lines: number; gate: string; prUrl: string | null }[];
  /** Worker crashes in each of 75 equal parts of the run, for the picture of the night. */
  crashes: number[];
  startedAt: string;
  endedAt: string | null;
}

const RULES: Record<Invariant, string> = {
  "one-charge-per-order": "one order, one charge",
  "one-order-per-order": "one purchase, one saved order",
  "one-receipt-per-order": "one order, one receipt",
  "effects-match-input": "what is saved matches what was ordered",
  "no-orphan-effects": "no charge without an order",
  "jobs-terminal": "every job finishes",
} as Record<Invariant, string>;

const WHERE: Record<string, string> = {
  H0: "before the charge",
  H1: "after the charge, before the answer arrived",
  H2: "after the charge, before saving the order",
  H3: "after saving the order, before the receipt",
  H4: "after the receipt, before closing the job",
};

/** Bars in the picture of the night: one for five minutes of a run of 6.25 hours. */
const PARTS = 75;

function count(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString("en-IN")} ${n === 1 ? one : many}`;
}

function rupees(paise: number): string {
  return `₹${Math.round(paise / 100).toLocaleString("en-IN")}`;
}

function hours(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return count(minutes, "minute");
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? count(h, "hour") : `${count(h, "hour")} ${count(m, "minute")}`;
}

/** Money taken twice or more from synthetic customers, by the attempts on the original code. */
function overcharged(snapshot: RunSnapshot): number {
  const cases = new Map(snapshot.cases.map((c) => [c.caseId, c]));
  let paise = 0;
  for (const o of snapshot.observations) {
    if (o.kind !== "exercise" || o.revision !== "baseline") continue;
    for (const c of o.counts) {
      const order = cases.get(o.caseId)?.inputs.find((i) => i.orderId === c.orderId);
      if (order?.currency === "INR") paise += Math.max(0, c.successfulCharges - 1) * order.amountPaise;
    }
  }
  return paise;
}

function brokeLines(snapshot: RunSnapshot, report: ReportRecord): string[] {
  const t = report.totals;
  if (t.distinctFindings === 0)
    return [t.casesPassed > 0 ? `Nothing broke in the ${count(t.casesPassed, "case")} that gave a result.` : "Nothing I can prove."];
  const out = [
    `${t.casesReproduced} of ${count(t.casesFinished, "case")} failed three times out of three, while the same orders were fine without a crash.`,
  ];
  const shared = (Object.keys(RULES) as Invariant[]).find((i) => report.findings.every((f) => f.violatedInvariants.includes(i)));
  if (shared && report.findings.length > 1) {
    out.push(
      `I filed ${count(report.findings.length, "finding")}, but every one breaks the same rule: ${RULES[shared]}. Expect one weakness, not ${report.findings.length}.`,
    );
  }
  const extra = overcharged(snapshot);
  if (extra > 0) out.push(`Your checkout overcharged my pretend customers by ${rupees(extra)}. No real money moved.`);
  return out;
}

function gateOf(c: Candidate): string {
  return isVerified(c) ? "passed" : (c.gate?.status ?? "not checked");
}

function fixedLines(candidates: Candidate[]): string[] {
  if (candidates.length === 0) return ["Nothing. I have no patch for you."];
  const verified = candidates.filter(isVerified).length;
  const replayed = candidates.filter((c) => c.state === "quality_pending" || isVerified(c)).length;
  const out = [
    `Tirion wrote ${count(candidates.length, "patch", "patches")}. ${candidates.length === 1 ? (replayed === 1 ? "It" : "It has not") : replayed === candidates.length ? "All of them" : `${replayed} of them`} ${candidates.length === 1 && replayed === 0 ? "passed my replay" : "survived the same crash when I replayed it"}.`,
  ];
  out.push(
    verified === 0
      ? "That is not the same as fixed. None has passed the SonarQube gate, so I count zero finished repairs."
      : `${count(verified, "patch", "patches")} also passed the SonarQube gate. I merged nothing.`,
  );
  return out;
}

function wrongLines(snapshot: RunSnapshot, report: ReportRecord): string[] {
  const t = report.totals;
  const out: string[] = [];
  if (t.casesBlocked > 0) {
    const lab = snapshot.cases.filter((c) => c.phase === "blocked" && c.transitions.some((x) => x.reason.startsWith("lab blocked"))).length;
    out.push(
      lab === t.casesBlocked
        ? `My own test lab failed in ${count(t.casesBlocked, "case")}. ${t.casesBlocked === 1 ? "It says" : "They say"} nothing about your checkout.`
        : `${count(t.casesBlocked, "case")} stopped before I got an answer.`,
    );
  }
  if (t.casesInconclusive > 0)
    out.push(
      `${count(t.casesInconclusive, "case")} failed in a different way each time, so I called ${t.casesInconclusive === 1 ? "it" : "them"} inconclusive.`,
    );
  if (t.rejectedRepairs > 0) out.push(`I threw away ${count(t.rejectedRepairs, "patch", "patches")} that did not hold up.`);
  if (t.resumes > 0) out.push(`I was stopped and restarted ${count(t.resumes, "time")}. I carried on from the last checkpoint.`);
  if (report.partial) out.push("This run did not finish, so treat every number here as a minimum.");
  return out.length > 0 ? out : ["Nothing that I noticed."];
}

function needLines(candidates: Candidate[], report: ReportRecord): string[] {
  const out: string[] = [];
  const ready = candidates.filter(isVerified);
  const waiting = candidates.filter((c) => c.state === "quality_pending");
  const human = candidates.filter((c) => c.state === "needs_human");
  if (ready.length > 0) out.push(`Read ${count(ready.length, "patch", "patches")} and decide whether to merge.`);
  if (waiting.length > 0)
    out.push(
      `Do not merge ${waiting.length === 1 ? "the waiting patch" : `the ${waiting.length} waiting patches`} yet. Put ${waiting.length === 1 ? "it" : "one"} through SonarQube first.`,
    );
  const patched = new Set(candidates.map((c) => c.findingId));
  const without = report.findings.filter((f) => !patched.has(f.findingId)).length;
  if (without > 0)
    out.push(
      `${count(without, "finding")} ${without === 1 ? "has" : "have"} no patch yet. Run me again after you merge, or ask me to repair ${without === 1 ? "it" : "them"}.`,
    );
  if (human.length > 0) out.push(`Look at ${count(human.length, "repair")} I could not finish.`);
  if (report.totals.casesBlocked + report.totals.casesInconclusive > 0)
    out.push(`Run the ${count(report.totals.casesBlocked + report.totals.casesInconclusive, "case")} without an answer again.`);
  return out.length > 0 ? out : ["Nothing. Have a coffee."];
}

/** Pure and deterministic, like the report it introduces. */
export function buildMorningNote(snapshot: RunSnapshot, report: ReportRecord): MorningNote {
  const stops = snapshot.events.filter((e) => e.action === "worker.stopped");
  const length = Math.max(1, report.activeIntervalMs);
  const crashes = Array.from({ length: PARTS }, () => 0);
  for (const e of stops) {
    const part = Math.min(PARTS - 1, Math.floor((e.elapsedMs / length) * PARTS));
    crashes[part] = (crashes[part] ?? 0) + 1;
  }
  const byId = new Map(report.findings.map((f) => [f.findingId, f]));
  const did =
    stops.length > 0
      ? `I crashed your ${snapshot.run.target} worker ${count(stops.length, "time")} in ${hours(report.activeIntervalMs)}`
      : `I worked for ${hours(report.activeIntervalMs)}`;
  const verdict =
    report.totals.distinctFindings === 0
      ? "I found nothing I can prove."
      : report.totals.verifiedRepairs > 0
        ? `It broke, and ${count(report.totals.verifiedRepairs, "patch is", "patches are")} ready for you.`
        : "It broke, and nothing is ready to merge.";
  return {
    runId: report.runId,
    partial: report.partial,
    fixture: snapshot.events.some((e) => e.fixture),
    greeting: "Good morning.",
    lead: `${did}. ${verdict}`,
    broke: brokeLines(snapshot, report),
    fixed: fixedLines(report.candidates),
    wentWrong: wrongLines(snapshot, report),
    needsYou: needLines(report.candidates, report),
    patches: report.candidates.flatMap((c) =>
      c.patchPath === null
        ? []
        : [
            {
              finding: c.findingId,
              what: WHERE[byId.get(c.findingId)?.hook ?? ""] ?? "no crash point recorded",
              path: c.patchPath,
              lines: c.linesChanged,
              gate: gateOf(c),
              prUrl: c.prUrl,
            },
          ],
    ),
    crashes,
    startedAt: report.startedAt,
    endedAt: report.endedAt,
  };
}

const SECTIONS = [
  ["What broke", "broke"],
  ["What I fixed", "fixed"],
  ["What went wrong on my side", "wentWrong"],
  ["What I need from you", "needsYou"],
] as const;

function banner(n: MorningNote): string | null {
  return n.fixture ? "Practice data. This was not a real night." : null;
}

function ist(iso: string | null): string {
  return iso === null ? "still running" : `${new Date(Date.parse(iso) + 5.5 * 3_600_000).toISOString().slice(11, 16)} IST`;
}

/** The text of the voice note. It says the same as the page, without the list of patches. */
export function morningSpeech(n: MorningNote): string {
  const said = [banner(n), n.greeting, n.lead, ...SECTIONS.flatMap(([title, key]) => [`${title}.`, ...n[key]])];
  return `${said
    .filter((s) => s !== null)
    .join(" ")
    .replace(/₹([\d,]+)/g, "$1 rupees")}\n`;
}

/** `base` is the path from the Markdown file to the run directory, for the patch links. */
export function renderMorningMarkdown(n: MorningNote, base = "."): string {
  const out = [`# ${n.greeting}`, "", `**${n.lead}**`, ""];
  const b = banner(n);
  if (b) out.unshift(`> ${b}`, "");
  for (const [title, key] of SECTIONS) out.push(`## ${title}`, "", ...n[key].map((s) => `- ${s}`), "");
  if (n.patches.length > 0) {
    out.push("## Every patch", "", "| Where I crashed the worker | Lines | SonarQube | Patch |", "| --- | --- | --- | --- |");
    for (const p of n.patches) {
      const link = `[diff](${base}/${p.path})${p.prUrl ? ` · [pull request](${p.prUrl})` : ""}`;
      out.push(`| ${p.what} | ${p.lines} | ${p.gate} | ${link} |`);
    }
    out.push("");
  }
  out.push(
    `Night shift: ${ist(n.startedAt)} to ${ist(n.endedAt)}. Run \`${n.runId}\`. The [full report](${base}/report.md) has the evidence.`,
    "",
  );
  return out.join("\n");
}

const STYLE = `
:root { color-scheme: light; --ink: #1b1f2a; --paper: #faf7f2; --orange: #e65809; --dawn: #ffb48a; --quiet: #5c6170; }
* { box-sizing: border-box; }
body { margin: 0; background: var(--paper); color: var(--ink); font: 18px/1.5 "Avenir Next", "Segoe UI", system-ui, sans-serif; }
header { background: var(--ink); color: var(--paper); padding: 3rem 1.5rem 0; }
header > *, main { max-width: 64rem; margin-inline: auto; }
h1 { font: 900 clamp(2.6rem, 7vw, 4.6rem)/1.05 "Iowan Old Style", Georgia, serif; margin: 0 auto 0.8rem; }
.lead { font-size: clamp(1.2rem, 2.6vw, 1.6rem); line-height: 1.35; max-width: 64rem; margin-block: 0 2rem; text-wrap: pretty; }
.night { display: block; width: 100%; height: 84px; }
.night rect { fill: var(--dawn); }
.hours { display: flex; justify-content: space-between; color: #c9cbd3; font-size: 0.85rem; padding-block: 0.4rem 1rem; }
.practice { background: var(--orange); padding: 0.5rem 0.8rem; font-weight: 700; }
main { max-width: 67rem; padding: 2.2rem 1.5rem 3rem; display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 26rem), 1fr)); gap: 1.8rem 3rem; }
h2 { font: 800 1.35rem/1.2 "Iowan Old Style", Georgia, serif; margin: 0 0 0.5rem; }
section p { margin: 0 0 0.6rem; text-wrap: pretty; }
.need { background: #b84300; color: #fff; padding: 1.2rem 1.4rem 0.8rem; font-weight: 600; }
details, footer { grid-column: 1 / -1; }
summary { cursor: pointer; font-weight: 700; padding-block: 0.4rem; }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: 0.95rem; }
th, td { text-align: left; padding: 0.4rem 0.8rem 0.4rem 0; border-bottom: 1px solid #ddd6c9; }
td:nth-child(2) { font-variant-numeric: tabular-nums; }
a { color: #a33c00; }
footer { color: var(--quiet); font-size: 0.9rem; }
`.trim();

export function renderMorningHtml(n: MorningNote, base = "."): string {
  const e = escapeHtml;
  const b = banner(n);
  const total = n.crashes.reduce((a, c) => a + c, 0);
  const most = Math.max(1, ...n.crashes);
  const bars = n.crashes
    .map((c, i) => (c === 0 ? "" : `<rect x="${i * 10}" y="${84 - (80 * c) / most}" width="7" height="${(80 * c) / most}"/>`))
    .join("");
  const sections = SECTIONS.map(
    ([title, key]) =>
      `<section${key === "needsYou" ? ' class="need"' : ""}>\n<h2>${title}</h2>\n${n[key].map((s) => `<p>${e(s)}</p>`).join("\n")}\n</section>`,
  ).join("\n");
  const rows = n.patches
    .map((p) => {
      const pr = p.prUrl?.startsWith("https://") ? ` · <a href="${e(p.prUrl)}" rel="noopener noreferrer">pull request</a>` : "";
      return `<tr><td>${e(p.what)}</td><td>${p.lines}</td><td>${e(p.gate)}</td><td><a href="${e(`${base}/${p.path}`)}">diff</a>${pr}</td></tr>`;
    })
    .join("\n");
  const patches =
    n.patches.length === 0
      ? ""
      : `<details>\n<summary>Every patch (${n.patches.length})</summary>\n<div class="scroll"><table>\n<thead><tr><th>Where I crashed the worker</th><th>Lines</th><th>SonarQube</th><th>Patch</th></tr></thead>\n<tbody>\n${rows}\n</tbody>\n</table></div>\n</details>\n`;
  const night =
    total === 0
      ? ""
      : `<svg class="night" viewBox="0 0 ${PARTS * 10} 84" preserveAspectRatio="none" role="img" aria-label="${total} worker crashes across the night">${bars}</svg>\n`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Good morning from Encore</title>
<style>
${STYLE}
</style>
</head>
<body>
<header>
${b ? `<p class="practice">${e(b)}</p>\n` : ""}<h1>${e(n.greeting)}</h1>
<p class="lead">${e(n.lead)}</p>
${night}<div class="hours"><span>${e(ist(n.startedAt))}</span>${total === 0 ? "" : "<span>taller bar, more crashes</span>"}<span>${e(ist(n.endedAt))}</span></div>
</header>
<main>
${sections}
${patches}<footer>Run ${e(n.runId)}. The <a href="${e(base)}/report.html">full report</a> has the evidence for every line.</footer>
</main>
</body>
</html>
`;
}

/** The three forms of the note, for the runner. */
export function renderMorning(snapshot: RunSnapshot, report: ReportRecord): { md: string; html: string; speech: string } {
  const note = buildMorningNote(snapshot, report);
  return { md: renderMorningMarkdown(note), html: renderMorningHtml(note), speech: morningSpeech(note) };
}
