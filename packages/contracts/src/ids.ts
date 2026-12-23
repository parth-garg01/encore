import { createHash, randomBytes } from "node:crypto";
import { compareCodeUnits } from "./text.ts";

/** Stable, sortable, human-readable IDs: <prefix>_<UTC compact>_<random>. */
export function newId(prefix: "run" | "case" | "fnd" | "cand" | "op", clock: () => number = Date.now): string {
  const t = new Date(clock())
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  return `${prefix}_${t}_${randomBytes(3).toString("hex")}`;
}

export function sha256(data: string | Uint8Array): string {
  return `sha256:${createHash("sha256").update(data).digest("hex")}`;
}

/** Canonical JSON (sorted keys) so digests are stable across processes. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort(compareCodeUnits))
      out[k] = sortKeys((value as Record<string, unknown>)[k]);
    return out;
  }
  return value;
}

/**
 * Journal key for an external operation (PRD 7 point 3): derived from run, scenario,
 * source revision, phase, logical operation and intended attempt. A restarted attempt
 * recomputes the same key; a new reproduction passes a new attempt.
 */
export function operationKey(parts: {
  runId: string;
  scenario: string;
  sourceSha: string;
  phase: string;
  operation: string;
  attempt: number;
}): string {
  const h = createHash("sha256").update(canonicalJson(parts)).digest("hex").slice(0, 32);
  return `op_${h}`;
}

/** Fingerprint used to deduplicate findings and repairs across cycles. */
export function findingFingerprint(parts: { target: string; hook: string | null; invariants: string[]; deliveryPattern: string }): string {
  return `${parts.target}:${parts.hook ?? "nohook"}:${[...parts.invariants].sort(compareCodeUnits).join("+")}:${parts.deliveryPattern}`
    .toLowerCase()
    .replace(/[^a-z0-9:_+-]/g, "-")
    .replace(/\+/g, "_");
}
