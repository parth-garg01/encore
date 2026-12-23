// Builds the public subset of a verified run. Every file and every field is chosen here by name: anything new that the
// product starts to record stays private until it is added to a list below.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { ReportRecord, sha256 } from "@encore/contracts";
import type { Candidate, EventRecord, Observation } from "@encore/contracts";
import { buildReport, renderHtml, renderJson, renderMarkdown } from "@encore/report";
import { interruptionsOf, verifyRun, workloadOf } from "./checks.ts";
import type { VerifyResult } from "./checks.ts";
import { EvidenceError, insideRun, isObject, readJson, toPosix } from "./load.ts";
import type { Json, LoadedRun } from "./load.ts";
import { scanFile } from "./scan.ts";
import type { Hit, PrivateTerms } from "./scan.ts";

export type ExportKind = "overnight" | "recovery";

export class ExportRefused extends EvidenceError {
  override name = "ExportRefused";
  readonly hits: Hit[];
  constructor(message: string, hits: Hit[] = []) {
    super(message);
    this.hits = hits;
  }
}

const EVENT_DETAIL = new Set(
  `activeLabs attempt batch budgetRemaining caseIds candidateSha cases cases_blocked cases_inconclusive cases_passed cases_planned
  cases_reproduced changedFiles checkpointGeneration control decidedBy deliveryPattern detail fallbackReason files findingStatus
  fingerprint from gate generation hook how key kind lastDurableStep lastSeq linesChanged maxCases model modelCalls monotonicMs
  nextAction operation ordinal phase planned prUrl previousStatus profile qualifying rationale reason replay reproductions
  reusedOperations revision role seed state status step strategy target verdict violated waiting workflowKey durationMs`.split(/\s+/),
);
const CASE_FIELDS =
  "schemaVersion runId at caseId target workflow phase revision seed hook interruptions deliveryPattern providerDelayMs expectedInvariants sourceSha reason sourceRefs transitions attempt";
const INPUT_FIELDS = "orderId customerId amountPaise currency paymentToken";
const OBSERVATION_FIELDS =
  "schemaVersion runId at caseId attempt kind revision sourceSha hookReached persistedRowIds counts invariants finalJobStates elapsedMs verdict verdictReason serviceVersions";
const EVIDENCE_FIELDS =
  "schemaVersion runId at caseId findingId verdict verdictReason controlVerdict reproductions observed expected violated replayRecipe analysis decidedBy";
const ROW_FIELDS = {
  charges: "id orderRef customerId amountPaise currency status idempotencyKey createdAt",
  orders: "id orderId customerId amountPaise currency chargeId createdAt",
  receipts: "id orderRef chargeId amountPaise currency idempotencyKey createdAt",
  attempts: "id orderId attempt outcome",
} as const;

const LOCAL_PATH = /(file:\/\/)?(\/Users|\/home|\/root|\/private|\/var\/folders)\/[^\s"'`<>(),;:]*/g;

/** Starts only at the first character of an address, or directly after another one, so that a long text is read once. */
export const SYNTHETIC_RECIPIENT = /(?:(?<![A-Za-z0-9._-])|(?<=@example\.test))[A-Za-z0-9._-]+@example\.test\b/g;

/** Local paths and synthetic recipients are replaced. Credentials and other emails are not: they must stop the export. */
function scrub<T>(value: T): T {
  if (typeof value === "string")
    return value.replace(LOCAL_PATH, "[local-path]").replace(SYNTHETIC_RECIPIENT, "[synthetic-recipient]") as T;
  if (Array.isArray(value)) return value.map((v) => scrub(v as unknown)) as T;
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v)])) as T;
  return value;
}

function pick(value: unknown, fields: string): Json {
  if (!isObject(value)) throw new EvidenceError("expected a record");
  return Object.fromEntries(
    fields
      .split(/\s+/)
      .filter((f) => value[f] !== undefined)
      .map((f) => [f, value[f]]),
  );
}

const json = (value: unknown): string => `${JSON.stringify(scrub(value), null, 2)}\n`;

function publicEvent(e: EventRecord): Json {
  return {
    ...pick(e, "schemaVersion runId seq at elapsedMs actor action status caseId findingId candidateId correlationId"),
    detail: Object.fromEntries(Object.entries(e.detail).filter(([k]) => EVENT_DETAIL.has(k))),
  };
}

const publicObservation = (o: Observation): Json => ({
  ...pick(o, OBSERVATION_FIELDS),
  barrierEvents: o.barrierEvents.map((b) => pick(b, "hook at exitObserved")),
});

function publicRows(rows: unknown): Json {
  if (!isObject(rows)) throw new EvidenceError("rows.json is not a record");
  return Object.fromEntries(
    Object.entries(ROW_FIELDS).map(([table, fields]) => [table, ((rows[table] ?? []) as unknown[]).map((r) => pick(r, fields))]),
  );
}

const publicCandidate = (c: Candidate): Candidate => ({ ...c, editor: { ...c.editor, sessionId: null } });

function runFiles(run: LoadedRun, files: Map<string, string>): void {
  const { runDir, snapshot, manifest } = run;
  files.set("events.jsonl", snapshot.events.map((e) => `${JSON.stringify(scrub(publicEvent(e)))}\n`).join(""));
  files.set(
    "manifest.json",
    json({
      ...pick(manifest, "runId sourceSha manifestDigest configDigest startedAt profile seed lab model target"),
      versions: isObject(manifest.versions) ? pick(manifest.versions, "node omegaCore encore") : {},
      endedAt: snapshot.run.endedAt,
      elapsedMs: snapshot.run.endedAt === null ? null : Date.parse(snapshot.run.endedAt) - Date.parse(snapshot.run.startedAt),
      limits: snapshot.run.limits,
      workload: workloadOf(run),
      interruptions: interruptionsOf(run),
    }),
  );
  for (const c of snapshot.cases) {
    const dir = `cases/${c.caseId}`;
    files.set(`${dir}/case.json`, json({ ...pick(c, CASE_FIELDS), inputs: c.inputs.map((i) => pick(i, INPUT_FIELDS)) }));
    const evidence = insideRun(runDir, `${dir}/evidence.json`);
    if (evidence !== null) files.set(`${dir}/evidence.json`, json(pick(readJson(evidence), EVIDENCE_FIELDS)));
  }
  for (const f of run.observationFiles) {
    const label = `${f.observation.kind}-${f.observation.attempt}`;
    files.set(f.path, json(publicObservation(f.observation)));
    const rows = insideRun(f.dir, `exec/${label}/rows.json`);
    if (rows !== null) files.set(`${dirname(f.path)}/rows-${label}.json`, json(publicRows(readJson(rows))));
  }
  for (const c of snapshot.candidates) {
    files.set(`repairs/${c.candidateId}/candidate.json`, json(publicCandidate(c)));
    const patch = c.patchPath === null ? null : insideRun(runDir, c.patchPath);
    // Byte for byte, so that patchHash still holds. A private value in a patch therefore stops the export.
    if (c.patchPath !== null && patch !== null) files.set(c.patchPath, readFileSync(patch, "utf8"));
    const regression = insideRun(runDir, `repairs/${c.candidateId}/attempts/a${c.attempt}/regression.json`);
    if (regression !== null) {
      const r = readJson(regression) as Json;
      const outcome = (v: unknown): Json | null => (isObject(v) ? pick(v, "passed failureKind exitCode durationMs") : null);
      files.set(
        `repairs/${c.candidateId}/regression.json`,
        json({ path: r.path, baseline: outcome(r.baseline), candidate: outcome(r.candidate) }),
      );
    }
  }
  // Rendered again from the public record: the evidence table may only name files that are published.
  const full = buildReport(snapshot);
  const report = ReportRecord.parse(
    scrub({
      ...full,
      candidates: full.candidates.map(publicCandidate),
      evidence: full.evidence.filter((e) => files.has(e.path)),
    }),
  );
  files.set("report.json", renderJson(report));
  files.set("report.md", renderMarkdown(report));
  files.set("report.html", renderHtml(report));
}

function recoveryFile(run: LoadedRun): string {
  const drill = readJson(join(run.runDir, "drill.json")) as Json;
  const state = (v: unknown): Json => {
    const s = pick(v, "status maxCases counters lastSeq cases executions journal checkpoint");
    return { ...s, journal: ((s.journal ?? []) as unknown[]).map((j) => pick(j, "key operation status beginCount digest")) };
  };
  return json({
    ...pick(drill, "runId killAfter seed lab lastDurableStep reusedOperations passed"),
    assertions: (drill.assertions as unknown[]).map((a) => pick(a, "name pass detail")),
    before: state(drill.before),
    after: state(drill.after),
  });
}

/** Sorted relative paths of all files; links and special files are returned too, so that the scan rejects them. */
function listFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => !e.isDirectory())
    .map((e) => toPosix(relative(dir, join(e.parentPath, e.name))))
    .sort();
}

function scanDir(dir: string, terms: PrivateTerms): Hit[] {
  return listFiles(dir).flatMap((file) => scanFile(file, readFileSync(join(dir, file)), terms));
}

/** The real path of something that may not exist yet: links are resolved up to the nearest existing parent. */
function realPath(path: string): string {
  return existsSync(path) ? realpathSync(path) : join(realPath(dirname(path)), basename(path));
}

export interface ExportOptions {
  kind: ExportKind;
  outDir: string;
  terms: PrivateTerms;
  now?: number;
}

export interface ExportResult {
  outDir: string;
  files: number;
  bytes: number;
  verification: VerifyResult;
}

/** Verify, build, scan and only then move the subset into place. Nothing appears at `outDir` unless every step passes. */
export function exportRun(run: LoadedRun, opts: ExportOptions): ExportResult {
  const outDir = resolve(opts.outDir);
  if (existsSync(outDir) && readdirSync(outDir).length > 0) throw new ExportRefused(`${outDir} is not empty; review and remove it first`);
  if (`${realPath(outDir)}${sep}`.startsWith(run.runDir + sep)) throw new ExportRefused("the output directory is inside the run");
  const verification = verifyRun(run, { expect: opts.kind, ...(opts.now === undefined ? {} : { now: opts.now }) });
  if (!verification.passed) {
    const ids = verification.checks.filter((c) => c.problems.length > 0).map((c) => c.id);
    throw new ExportRefused(`the evidence does not verify (${ids.join(", ")}); run verify:evidence with --expect ${opts.kind}`);
  }

  const files = new Map<string, string>();
  runFiles(run, files);
  if (opts.kind === "recovery") files.set("recovery.json", recoveryFile(run));
  const entries = [...files].sort(([a], [b]) => (a < b ? -1 : 1));
  const list = entries.map(([path, text]) => ({ path, bytes: Buffer.byteLength(text), sha256: sha256(text).slice("sha256:".length) }));
  files.set(
    "digests.json",
    json({
      schemaVersion: "encore/1",
      kind: opts.kind,
      runId: verification.runId,
      sourceSha: run.snapshot.run.baseSha,
      verification: {
        passed: verification.passed,
        qualifying: verification.qualifying,
        qualityStatus: verification.qualityStatus,
        elapsedMs: verification.elapsedMs,
        maxWorkGapMs: verification.maxWorkGapMs,
        warnings: verification.checks.flatMap((c) => c.warnings.map((w) => `${c.id}: ${w}`)),
      },
      files: list,
    }),
  );
  files.set("SHA256SUMS", list.map((f) => `${f.sha256}  ${f.path}\n`).join(""));

  mkdirSync(dirname(outDir), { recursive: true });
  const staging = mkdtempSync(join(dirname(outDir), `.${basename(outDir)}-staging-`));
  try {
    for (const [path, text] of files) {
      mkdirSync(dirname(join(staging, path)), { recursive: true });
      writeFileSync(join(staging, path), text);
    }
    const hits = scanDir(staging, opts.terms);
    if (hits.length > 0) throw new ExportRefused(`the scan found ${hits.length} private or unexpected item(s)`, hits);
    const problems = checkExport(staging, opts.terms);
    if (problems.length > 0) throw new ExportRefused(problems.join("; "));
    rmSync(outDir, { recursive: true, force: true });
    renameSync(staging, outDir);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return { outDir, files: files.size, bytes: [...files.values()].reduce((n, t) => n + Buffer.byteLength(t), 0), verification };
}

/** Check an exported directory again, for example before it is committed: digests, extra files, private data, report. */
export function checkExport(dir: string, terms: PrivateTerms): string[] {
  const problems: string[] = [];
  let listed: { path: string; sha256: string }[] = [];
  try {
    const digests = readJson(join(dir, "digests.json")) as Json;
    listed = digests.files as typeof listed;
    const report = ReportRecord.parse(readJson(join(dir, "report.json")));
    const events = readFileSync(join(dir, "events.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as EventRecord);
    if (report.runId !== digests.runId || events.some((e, i) => e.seq !== i + 1 || e.runId !== digests.runId))
      problems.push("the report, event log and digest list do not describe one complete run");
    if (listed.filter((f) => /^cases\/[^/]+\/case\.json$/.test(f.path)).length !== report.totals.casesPlanned)
      problems.push("the published cases do not match the report total");
    if (readFileSync(join(dir, "report.md"), "utf8") !== renderMarkdown(report)) problems.push("report.md does not match report.json");
    if (readFileSync(join(dir, "report.html"), "utf8") !== renderHtml(report)) problems.push("report.html does not match report.json");
  } catch (err) {
    return [`the export cannot be read: ${err instanceof Error ? err.message : String(err)}`];
  }
  const present = new Set(listFiles(dir));
  for (const f of listed) {
    if (!present.has(f.path)) problems.push(`${f.path} is listed, but missing`);
    else if (sha256(readFileSync(join(dir, f.path))) !== `sha256:${f.sha256}`) problems.push(`${f.path} does not match its digest`);
  }
  const known = new Set([...listed.map((f) => f.path), "digests.json", "SHA256SUMS"]);
  for (const path of present) if (!known.has(path)) problems.push(`${path} is not in the digest list`);
  const sums = listed.map((f) => `${f.sha256}  ${f.path}\n`).join("");
  if (!present.has("SHA256SUMS") || readFileSync(join(dir, "SHA256SUMS"), "utf8") !== sums) problems.push("SHA256SUMS does not match digests.json");
  for (const h of scanDir(dir, terms)) problems.push(`${h.file}:${h.line}: ${h.rule}`);
  return problems;
}
