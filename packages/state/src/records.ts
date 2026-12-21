import {
  assertCaseTransition,
  assertRepairTransition,
  Candidate,
  Capability,
  CaseRecord,
  canonicalJson,
  Finding,
  Observation,
  parseRecord,
  redact,
  RunRecord,
} from "@encore/contracts";
import type { CaseState, RepairState } from "@encore/contracts";
import type { StoreCtx } from "./db.ts";

interface JsonRow {
  json: string;
}

function definedOnly<T extends object>(patch: T): Partial<T> {
  return Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) as Partial<T>;
}

// ---------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------

export function readRun(ctx: StoreCtx): RunRecord | null {
  const row = ctx.get<JsonRow>("SELECT json FROM run WHERE id=1");
  return row ? parseRecord(RunRecord, JSON.parse(row.json)) : null;
}

export function writeRun(ctx: StoreCtx, run: RunRecord): void {
  ctx.run(
    "INSERT INTO run(id, run_id, json) VALUES(1, ?, ?) ON CONFLICT(id) DO UPDATE SET run_id=excluded.run_id, json=excluded.json",
    run.runId,
    JSON.stringify(run),
  );
}

export function createRuns(ctx: StoreCtx) {
  return {
    create(input: RunRecord): RunRecord {
      const parsed = parseRecord(RunRecord, input);
      return ctx.tx(() => {
        if (readRun(ctx)) throw new Error("run record already exists");
        const run: RunRecord = { ...parsed, leaseGeneration: ctx.generation ?? 0 };
        writeRun(ctx, run);
        return run;
      });
    },
    get(): RunRecord | null {
      return readRun(ctx);
    },
    /** Validated merge. `leaseGeneration` always comes from the lease. */
    update(patch: Partial<RunRecord>): RunRecord {
      return ctx.tx(() => {
        const current = readRun(ctx);
        if (!current) throw new Error("run record does not exist");
        const merged = parseRecord(RunRecord, { ...current, ...definedOnly(patch), leaseGeneration: ctx.generation ?? 0 });
        if (merged.runId !== current.runId) throw new Error("run id cannot change");
        writeRun(ctx, merged);
        return merged;
      });
    },
  };
}

// ---------------------------------------------------------------------------
// cases
// ---------------------------------------------------------------------------

function parseCase(json: string): CaseRecord {
  return parseRecord(CaseRecord, JSON.parse(json));
}

export function createCases(ctx: StoreCtx) {
  const get = (id: string): CaseRecord | null => {
    const row = ctx.get<JsonRow>("SELECT json FROM cases WHERE case_id=?", id);
    return row ? parseCase(row.json) : null;
  };
  return {
    /** Idempotent: identical JSON for the same case ID is a no-op, different JSON throws. */
    insert(input: CaseRecord, ordinal: number): CaseRecord {
      const parsed = parseRecord(CaseRecord, input);
      return ctx.tx(() => {
        const existing = get(parsed.caseId);
        if (existing) {
          if (canonicalJson(existing) !== canonicalJson(parsed))
            throw new Error(`case ${parsed.caseId} already exists with different content`);
          return existing;
        }
        ctx.run(
          "INSERT INTO cases(case_id, ordinal, phase, json, updated_at) VALUES(?, ?, ?, ?, ?)",
          parsed.caseId,
          ordinal,
          parsed.phase,
          JSON.stringify(parsed),
          ctx.now(),
        );
        return parsed;
      });
    },
    get,
    list(): CaseRecord[] {
      return ctx.all<JsonRow>("SELECT json FROM cases ORDER BY ordinal").map((r) => parseCase(r.json));
    },
    /** Same-phase transitions are no-ops (repeated delivery). */
    transition(caseId: string, to: CaseState, reason: string, attempt?: number): CaseRecord {
      return ctx.tx(() => {
        const current = get(caseId);
        if (!current) throw new Error(`unknown case ${caseId}`);
        if (current.phase === to) return current;
        assertCaseTransition(current.phase, to);
        const at = ctx.now();
        const next = parseRecord(CaseRecord, {
          ...current,
          phase: to,
          transitions: [
            ...current.transitions,
            { from: current.phase, to, reason: redact(reason).slice(0, 500), attempt: attempt ?? current.attempt, at },
          ],
        });
        ctx.run("UPDATE cases SET phase=?, json=?, updated_at=? WHERE case_id=?", to, JSON.stringify(next), at, caseId);
        return next;
      });
    },
  };
}

// ---------------------------------------------------------------------------
// observations
// ---------------------------------------------------------------------------

export function createObservations(ctx: StoreCtx) {
  const byKey = (opKey: string): Observation => {
    const row = ctx.get<JsonRow>("SELECT json FROM observations WHERE op_key=?", opKey);
    if (!row) throw new Error(`observation ${opKey} not found`);
    return parseRecord(Observation, JSON.parse(row.json));
  };
  return {
    /** Idempotent by opKey: a second put returns the first row. */
    put(input: Observation, opKey: string): Observation {
      const parsed = parseRecord(Observation, input);
      return ctx.tx(() => {
        ctx.run(
          `INSERT INTO observations(case_id, kind, attempt, revision, op_key, json) VALUES(?, ?, ?, ?, ?, ?)
           ON CONFLICT(op_key) DO NOTHING`,
          parsed.caseId,
          parsed.kind,
          parsed.attempt,
          parsed.revision,
          opKey,
          JSON.stringify(parsed),
        );
        return byKey(opKey);
      });
    },
    list(caseId?: string): Observation[] {
      const rows =
        caseId === undefined
          ? ctx.all<JsonRow>("SELECT json FROM observations ORDER BY id")
          : ctx.all<JsonRow>("SELECT json FROM observations WHERE case_id=? ORDER BY id", caseId);
      return rows.map((r) => parseRecord(Observation, JSON.parse(r.json)));
    },
  };
}

// ---------------------------------------------------------------------------
// findings
// ---------------------------------------------------------------------------

function parseFinding(json: string): Finding {
  return parseRecord(Finding, JSON.parse(json));
}

export function createFindings(ctx: StoreCtx) {
  const get = (id: string): Finding | null => {
    const row = ctx.get<JsonRow>("SELECT json FROM findings WHERE finding_id=?", id);
    return row ? parseFinding(row.json) : null;
  };
  return {
    /** Deduplicates by fingerprint: keeps the first findingId, merges reproduction case IDs, keeps status. */
    upsertByFingerprint(input: Finding): { finding: Finding; created: boolean } {
      const parsed = parseRecord(Finding, input);
      return ctx.tx(() => {
        const row = ctx.get<JsonRow>("SELECT json FROM findings WHERE fingerprint=?", parsed.fingerprint);
        if (!row) {
          ctx.run(
            "INSERT INTO findings(finding_id, fingerprint, json) VALUES(?, ?, ?)",
            parsed.findingId,
            parsed.fingerprint,
            JSON.stringify(parsed),
          );
          return { finding: parsed, created: true };
        }
        const existing = parseFinding(row.json);
        const merged = parseRecord(Finding, {
          ...existing,
          reproductionCaseIds: [...new Set([...existing.reproductionCaseIds, ...parsed.reproductionCaseIds])],
          reproductions: Math.max(existing.reproductions, parsed.reproductions),
        });
        ctx.run("UPDATE findings SET json=? WHERE finding_id=?", JSON.stringify(merged), merged.findingId);
        return { finding: merged, created: false };
      });
    },
    get,
    list(): Finding[] {
      return ctx.all<JsonRow>("SELECT json FROM findings ORDER BY rowid").map((r) => parseFinding(r.json));
    },
    update(id: string, patch: Partial<Finding>): Finding {
      return ctx.tx(() => {
        const current = get(id);
        if (!current) throw new Error(`unknown finding ${id}`);
        const merged = parseRecord(Finding, { ...current, ...definedOnly(patch), findingId: current.findingId });
        ctx.run("UPDATE findings SET fingerprint=?, json=? WHERE finding_id=?", merged.fingerprint, JSON.stringify(merged), id);
        return merged;
      });
    },
  };
}

// ---------------------------------------------------------------------------
// candidates
// ---------------------------------------------------------------------------

function parseCandidate(json: string): Candidate {
  return parseRecord(Candidate, JSON.parse(json));
}

export function createCandidates(ctx: StoreCtx) {
  const get = (id: string): Candidate | null => {
    const row = ctx.get<JsonRow>("SELECT json FROM candidates WHERE candidate_id=?", id);
    return row ? parseCandidate(row.json) : null;
  };
  return {
    /** Insert or replace by candidateId. */
    put(input: Candidate): Candidate {
      const parsed = parseRecord(Candidate, input);
      return ctx.tx(() => {
        ctx.run(
          `INSERT INTO candidates(candidate_id, finding_id, attempt, json) VALUES(?, ?, ?, ?)
           ON CONFLICT(candidate_id) DO UPDATE SET finding_id=excluded.finding_id, attempt=excluded.attempt, json=excluded.json`,
          parsed.candidateId,
          parsed.findingId,
          parsed.attempt,
          JSON.stringify(parsed),
        );
        return parsed;
      });
    },
    get,
    list(findingId?: string): Candidate[] {
      const rows =
        findingId === undefined
          ? ctx.all<JsonRow>("SELECT json FROM candidates ORDER BY rowid")
          : ctx.all<JsonRow>("SELECT json FROM candidates WHERE finding_id=? ORDER BY rowid", findingId);
      return rows.map((r) => parseCandidate(r.json));
    },
    /**
     * `attempt` is the attempt the repair is currently on. Re-entering `editing` after a failed
     * replay or gate starts attempt + 1 (bounded by assertRepairTransition) and is recorded as such.
     * A transition to the state the candidate is already in is a no-op.
     */
    transition(candidateId: string, to: RepairState, reason: string, attempt: number): Candidate {
      return ctx.tx(() => {
        const current = get(candidateId);
        if (!current) throw new Error(`unknown candidate ${candidateId}`);
        if (current.state === to) return current;
        assertRepairTransition(current.state, to, attempt);
        const nextAttempt = to === "editing" && current.state !== "proposed" ? attempt + 1 : attempt;
        const at = ctx.now();
        const next = parseRecord(Candidate, {
          ...current,
          state: to,
          attempt: nextAttempt,
          transitions: [
            ...current.transitions,
            { from: current.state, to, reason: redact(reason).slice(0, 500), attempt: nextAttempt, at },
          ],
        });
        ctx.run("UPDATE candidates SET attempt=?, json=? WHERE candidate_id=?", next.attempt, JSON.stringify(next), candidateId);
        return next;
      });
    },
  };
}

// ---------------------------------------------------------------------------
// capabilities and counters
// ---------------------------------------------------------------------------

export function createCapabilities(ctx: StoreCtx) {
  return {
    set(input: Capability): Capability {
      const parsed = Capability.parse(input);
      ctx.tx(() => {
        ctx.run(
          "INSERT INTO capabilities(name, json) VALUES(?, ?) ON CONFLICT(name) DO UPDATE SET json=excluded.json",
          parsed.name,
          JSON.stringify(parsed),
        );
      });
      return parsed;
    },
    list(): Capability[] {
      return ctx.all<JsonRow>("SELECT json FROM capabilities ORDER BY name").map((r) => Capability.parse(JSON.parse(r.json)));
    },
  };
}

export function createCounters(ctx: StoreCtx) {
  const value = (name: string): number => ctx.get<{ value: number }>("SELECT value FROM counters WHERE name=?", name)?.value ?? 0;
  const set = (name: string, v: number): void =>
    ctx.run("INSERT INTO counters(name, value) VALUES(?, ?) ON CONFLICT(name) DO UPDATE SET value=excluded.value", name, v);
  return {
    incr(name: string, by = 1): number {
      return ctx.tx(() => {
        const next = value(name) + by;
        set(name, next);
        return next;
      });
    },
    get(): Record<string, number> {
      const out: Record<string, number> = {};
      for (const r of ctx.all<{ name: string; value: number }>("SELECT name, value FROM counters ORDER BY name")) out[r.name] = r.value;
      return out;
    },
    /** Atomically increments when value < limit; returns false (and changes nothing) otherwise. */
    tryConsume(name: string, limit: number): boolean {
      return ctx.tx(() => {
        const current = value(name);
        if (current >= limit) return false;
        set(name, current + 1);
        return true;
      });
    },
  };
}
