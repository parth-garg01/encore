// `status`, `replay`, `report` and `dashboard`.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { TERMINAL_REPAIR_STATES } from "@encore/contracts";
import type { Candidate, Finding, Observation, TargetManifestResolved } from "@encore/contracts";
import { openRunStore, writeFileAtomic } from "@encore/state";
import type { RunStore } from "@encore/state";
import { CapabilityError, EXIT, integer, oneOf, print, printJson, text } from "./cli-args.ts";
import type { Flags } from "./cli-args.ts";
import { runLabKind } from "./cli-run.ts";
import { candidateSourceDir, isUnavailable, loadReport, sourcePrefixOf } from "./deps.ts";
import type { ReportDeps } from "./deps.ts";
import { ConfigError, RunNotFoundError, SourceMismatchError } from "./errors.ts";
import { createFixtureLab } from "./fixtures/fixture-lab.ts";
import { createFixtureReport } from "./fixtures/fixture-repair.ts";
import { startApiServer } from "./http.ts";
import { journalKey } from "./journaled.ts";
import { defaultManifestPath } from "./manifest.ts";
import { checkCaseId, repoRoot, runsRoot } from "./paths.ts";
import { requireRun, runView, withReadStore } from "./views.ts";
import { manifestResolver, requireRealDeps, withHeartbeat } from "./wiring.ts";

export async function statusCommand(flags: Flags): Promise<number> {
  const { runDir } = requireRun(text(flags, "run") ?? "latest", runsRoot());
  const status = withReadStore(runDir, (store) => {
    const view = runView(store);
    return {
      ...view,
      lastEvent: store.events.after(Math.max(0, view.lastSeq - 1), 1)[0] ?? null,
      lease: store.lease.current(),
      counters: store.counters.get(),
    };
  });
  if (flags.has("json")) {
    printJson(status);
    return EXIT.ok;
  }
  const { run, cases, findings, candidates, lastEvent, lease, counters } = status;
  const phases = new Map<string, number>();
  for (const c of cases) phases.set(c.phase, (phases.get(c.phase) ?? 0) + 1);
  print(`run ${run.runId}`);
  print(`status ${run.status}`);
  print(`profile ${run.profile} (seed ${run.seed}, model ${run.modelProfile})`);
  print(`qualifying ${run.qualifying ? "yes" : "no"}`);
  print(`cases ${cases.length}${[...phases].map(([phase, n]) => ` ${phase}=${n}`).join("")}`);
  print(`findings ${findings.length}`);
  for (const f of findings) print(`  ${f.findingId} ${f.status} ${f.violatedInvariants.join(",")} (${f.reproductions} reproductions)`);
  print(`candidates ${candidates.length}`);
  for (const c of candidates) print(`  ${c.candidateId} ${c.state} attempt ${c.attempt} for ${c.findingId}`);
  print(
    `last event ${lastEvent ? `#${lastEvent.seq} ${lastEvent.at} ${lastEvent.actor} ${lastEvent.action} ${lastEvent.status}` : "none"}`,
  );
  if (!lease) print("lease none");
  else if (lease.expiresAt === 0) print(`lease released (last owner ${lease.owner})`);
  else
    print(
      `lease ${lease.owner} ${lease.expiresAt < Date.now() ? "expired" : "expires"} ${new Date(lease.expiresAt).toISOString()} (generation ${lease.generation})`,
    );
  print(
    `counters ${
      Object.entries(counters)
        .map(([k, v]) => `${k}=${v}`)
        .join(" ") || "none"
    }`,
  );
  return EXIT.ok;
}

/** The newest candidate of the finding this case reproduced, with the worktree its repair attempt left behind. */
function candidateFor(store: RunStore, caseId: string): { candidate: Candidate; finding: Finding; worktree: string } {
  const finding = store.findings.list().find((f) => f.reproductionCaseIds.includes(caseId));
  const candidate = finding ? store.candidates.list(finding.findingId).at(-1) : undefined;
  if (!finding || !candidate) throw new RunNotFoundError(`case ${caseId} has no repair candidate`);
  for (let attempt = candidate.attempt; attempt >= 1; attempt--) {
    const key = journalKey(store, { scenario: candidate.candidateId, phase: "repair", operation: "repair.request", attempt });
    const worktree = (store.journal.get(key)?.result as { worktree?: string | null } | null | undefined)?.worktree;
    if (worktree && existsSync(worktree)) return { candidate, finding, worktree };
  }
  throw new RunNotFoundError(`candidate ${candidate.candidateId} has no worktree to replay on`);
}

export async function replayCommand(flags: Flags): Promise<number> {
  const env = process.env;
  const revision = oneOf(flags, "revision", ["baseline", "candidate"] as const, "baseline");
  const root = runsRoot(env);
  const { runId, runDir } = requireRun(text(flags, "run") ?? "latest", root);
  const caseId = checkCaseId(text(flags, "case") ?? "");
  const record = withReadStore(runDir, (s) => s.cases.get(caseId));
  if (!record) throw new RunNotFoundError(`case ${caseId} not found in ${runId}`);
  const kind = runLabKind(runDir);
  const real = kind === "real" ? await requireRealDeps(root, env) : null;
  const lab = real?.lab ?? createFixtureLab();

  const store = openRunStore(runDir);
  try {
    // The observation is written to the run, so a live controller must not be running it.
    store.lease.acquire({ owner: `replay:${process.pid}:${randomBytes(4).toString("hex")}` });
    try {
      const run = store.runs.get();
      if (!run) throw new SourceMismatchError(`run ${runId} has no run record`);
      const resolve = manifestResolver(real?.resolveManifest ?? undefined);
      const manifest: TargetManifestResolved = await resolve(savedManifestPath(runDir) ?? defaultManifestPath(run.target));
      let sourceDir = manifest.sourceDir;
      let candidateId: string | null = null;
      let findingId: string | null = null;
      let sourceSha = record.sourceSha;
      if (revision === "candidate") {
        const found = candidateFor(store, caseId);
        const { candidateSha, state } = found.candidate;
        if (candidateSha === null) {
          const reason = "candidate has no commit to replay";
          if (!TERMINAL_REPAIR_STATES.includes(state))
            store.candidates.transition(found.candidate.candidateId, "needs_human", reason, found.candidate.attempt);
          throw new SourceMismatchError(reason);
        }
        sourceSha = candidateSha;
        // The worktree is a checkout of the whole repository; the lab needs the target source inside it (D-020).
        sourceDir = candidateSourceDir(found.worktree, sourcePrefixOf(manifest.sourceDir), kind === "fixture");
        candidateId = found.candidate.candidateId;
        findingId = found.finding.findingId;
      } else if (manifest.sourceSha !== run.baseSha || manifest.digest !== run.manifestDigest) {
        throw new SourceMismatchError("source or manifest changed since the run started; the baseline cannot be replayed");
      }

      const attempt = 1 + Math.max(0, ...store.observations.list(caseId).map((o) => o.attempt));
      const opKey = journalKey(store, { scenario: caseId, phase: "manual-replay", operation: `lab.runCase.replay.${revision}`, attempt });
      const artifactDir = candidateId ? join(runDir, "repairs", candidateId, "manual-replay") : join(runDir, "cases", caseId);
      mkdirSync(artifactDir, { recursive: true });
      const observation: Observation = await withHeartbeat(store, async () => {
        await lab.up({ runId, manifest });
        try {
          store.counters.incr("labExecutions");
          return await lab.runCase({
            runId,
            caseRecord: { ...record, attempt, revision, sourceSha, candidateId: candidateId ?? record.candidateId },
            kind: "replay",
            sourceDir,
            artifactDir,
          });
        } finally {
          await lab.down({ runId });
        }
      });
      store.observations.put(observation, opKey);
      store.events.append({
        actor: "lab",
        action: "replay.manual",
        status: observation.verdict === "fail" ? "failed" : observation.verdict === "blocked" ? "blocked" : "ok",
        caseId,
        findingId,
        candidateId,
        correlationId: caseId,
        fixture: kind === "fixture",
        detail: { revision, attempt, verdict: observation.verdict, reason: observation.verdictReason.slice(0, 300) },
      });

      const { verdict, verdictReason, counts } = observation;
      if (flags.has("json")) printJson({ runId, caseId, revision, candidateId, attempt, verdict, reason: verdictReason, counts });
      else {
        print(`replay ${caseId} on ${revision}${candidateId ? ` ${candidateId}` : ""} (attempt ${attempt})`);
        print(`verdict ${verdict}: ${verdictReason}`);
        for (const c of counts) print(`  order ${c.orderId}: charges=${c.charges} orders=${c.orders} receipts=${c.receipts}`);
      }
      return EXIT.ok;
    } finally {
      store.lease.release();
    }
  } finally {
    store.close();
  }
}

function savedManifestPath(runDir: string): string | undefined {
  try {
    const meta = JSON.parse(readFileSync(join(runDir, "manifest.json"), "utf8")) as { manifestPath?: unknown };
    return typeof meta.manifestPath === "string" ? meta.manifestPath : undefined;
  } catch {
    return undefined;
  }
}

const FORMATS = ["json", "md", "html"] as const;

/** Reads the note out with the speech program of macOS. The text goes in on stdin, never on the command line. */
export function speak(speech: string, file: string, program = "/usr/bin/say"): string {
  const said = spawnSync(program, ["-r", "185", "--data-format=aac", "-o", file, "-f", "-"], {
    input: speech,
    encoding: "utf8",
    timeout: 120_000,
  });
  if (said.error || said.status !== 0) throw new CapabilityError("the voice note needs the `say` program of macOS");
  return file;
}

export async function reportCommand(flags: Flags): Promise<number> {
  const wanted = (text(flags, "formats") ?? FORMATS.join(",")).split(",").map((f) => f.trim());
  const unknown = wanted.find((f) => !(FORMATS as readonly string[]).includes(f));
  if (unknown !== undefined) throw new ConfigError(`unknown report format ${JSON.stringify(unknown)}; use ${FORMATS.join(",")}`);
  const { runId, runDir } = requireRun(text(flags, "run") ?? "latest", runsRoot());

  let renderer: ReportDeps;
  if (runLabKind(runDir) === "fixture") renderer = createFixtureReport();
  else {
    const loaded = await loadReport();
    if (isUnavailable(loaded)) throw new CapabilityError(loaded.unavailable.detail);
    renderer = loaded;
  }
  const snapshot = withReadStore(runDir, (s) => s.snapshot());
  const report = renderer.buildReport(snapshot);
  const render = { json: renderer.renderJson, md: renderer.renderMarkdown, html: renderer.renderHtml };
  const files: string[] = [];
  for (const format of FORMATS.filter((f) => wanted.includes(f))) {
    const file = join(runDir, `report.${format}`);
    writeFileAtomic(file, render[format](report));
    files.push(file);
  }
  const morning = renderer.renderMorning?.(snapshot, report);
  if (morning) {
    for (const format of ["md", "html"] as const) {
      const file = join(runDir, `morning.${format}`);
      writeFileAtomic(file, morning[format]);
      files.push(file);
    }
  }
  if (flags.has("voice")) {
    if (!morning) throw new CapabilityError("this run has no morning note to read out");
    files.push(speak(morning.speech, join(runDir, "morning.m4a")));
  }
  if (flags.has("json")) printJson({ runId, files, partial: report.partial, totals: report.totals });
  else for (const file of files) print(`wrote ${file}`);
  return EXIT.ok;
}

export async function dashboardCommand(flags: Flags): Promise<number> {
  const env = process.env;
  const root = runsRoot(env);
  const arg = text(flags, "run");
  const runId = arg === undefined ? null : requireRun(arg, root).runId;
  const base = Number(env.ENCORE_PORT_BASE);
  const port = integer(flags, "port", 65_535) ?? (Number(env.ENCORE_DASHBOARD_PORT) || (base ? base + 20 : 4173));
  const api = await startApiServer({ runsRoot: root, webDist: join(repoRoot(), "apps", "web", "dist"), port });
  const stopped = new Promise<void>((done) => {
    process.once("SIGINT", () => done());
    process.once("SIGTERM", () => done());
  });
  print(api.url);
  if (runId) print(`run ${runId}: ${api.url}api/runs/${runId}`);
  await stopped;
  await api.close();
  return EXIT.ok;
}
