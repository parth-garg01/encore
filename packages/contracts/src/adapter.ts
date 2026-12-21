import type { Candidate, Capability, CaseRecord, EventRecord, Finding, Observation, RunRecord } from "./records.ts";
import type { TargetManifestResolved } from "./manifest.ts";

/**
 * Contract between the coordinator (Agent A) and the lab (Agent B).
 * The lab owns infrastructure, processes and SQL checks; it never sees model output
 * other than the validated CaseRecord.
 */
export interface LabEnvironment {
  /** Unique per case so that datasets, Redis prefixes and DB schemas never overlap. */
  readonly labId: string;
  readonly runId: string;
}

export interface LabAdapter {
  readonly adapterId: "bullmq-checkout@1";
  /** Start shared services (Postgres cluster, Redis, provider) for a run. Idempotent. */
  up(opts: { runId: string; manifest: TargetManifestResolved }): Promise<{ services: Record<string, string> }>;
  /** Execute one case against a given source directory on a fresh, isolated dataset. */
  runCase(opts: {
    runId: string;
    caseRecord: CaseRecord;
    kind: "control" | "exercise" | "replay";
    /** Absolute directory holding the revision under test (baseline checkout or candidate worktree). */
    sourceDir: string;
    artifactDir: string;
    signal?: AbortSignal;
  }): Promise<Observation>;
  /** Remove only resources labelled with this run. Evidence is preserved. */
  down(opts: { runId: string }): Promise<{ removed: string[] }>;
}

/** Contract between Maintainer tools (Agent A) and the repair worker (Agent C). */
export interface RepairRequest {
  runId: string;
  findingId: string;
  candidateId: string;
  attempt: number;
  baseSha: string;
  repoRoot: string;
  sandboxRoot: string;
  editablePaths: string[];
  protectedPaths: string[];
  evidencePacket: string;
  timeoutS: number;
}

/**
 * Everything the report builder and the dashboard need about one run, read from
 * committed state by the runtime (Agent A). Report (Agent C) is a pure function of this.
 */
export interface RunSnapshot {
  run: RunRecord;
  cases: CaseRecord[];
  observations: Observation[];
  findings: Finding[];
  candidates: Candidate[];
  events: EventRecord[];
  capabilities: Capability[];
  checkpoints: { generation: number; at: string; digest: string; step: string }[];
  counters: { modelCalls: number; resumes: number; reusedOperations: number };
  /** Absolute run directory; artifact reads must stay inside it. */
  runDir: string;
}

/** Result of one repair attempt produced by @encore/repair (Agent C). */
export interface RepairResult {
  candidate: Candidate;
  /** Absolute path of the isolated worktree holding the candidate revision (for replay). */
  worktree: string | null;
}

/** Frozen HTTP API (read-only, loopback). Responses are JSON. */
export interface ApiRunsResponse {
  runs: RunRecord[];
}
export interface ApiRunResponse {
  run: RunRecord;
  cases: CaseRecord[];
  findings: Finding[];
  candidates: Candidate[];
  capabilities: Capability[];
  lastSeq: number;
}
export interface ApiEventsResponse {
  events: EventRecord[];
  /** Pass as `after` on the next poll. */
  nextAfter: number;
}
export interface ApiFindingResponse {
  finding: Finding;
  observations: Observation[];
  candidates: Candidate[];
  /** Events sharing this finding ID, in sequence order: the "How this fix was verified" timeline. */
  timeline: EventRecord[];
}
