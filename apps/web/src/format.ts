import type { EventRecord } from "@encore/contracts";

/** "2m 5s", "1h 2m 3s", "45s". */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

/** Compact tick label for the timeline axis. */
export function formatTick(ms: number): string {
  const total = Math.round(ms / 1000);
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m < 60) return s ? `${m}m${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h}h${m % 60}m` : `${h}h`;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function stamp(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

const IST_OFFSET_MS = 5.5 * 3600 * 1000;

export function formatUtc(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? iso : `${stamp(ms)} UTC`;
}

export function formatIst(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? iso : `${stamp(ms + IST_OFFSET_MS)} IST`;
}

/** "12:00:05 UTC". */
export function formatClock(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? iso : `${stamp(ms).slice(11)} UTC`;
}

export const shortSha = (sha: string): string => sha.slice(0, 7);

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

const STATUS_LABELS: Record<EventRecord["status"], string> = {
  info: "Info",
  started: "Started",
  ok: "OK",
  failed: "Failed",
  blocked: "Blocked",
  skipped: "Skipped",
  reused: "Reused",
  crashed: "Crashed",
  resumed: "Resumed",
};

export const statusLabel = (status: EventRecord["status"]): string => STATUS_LABELS[status] ?? status;

/** CSS tone for a status: orange interruptions, teal recovery or pass, muted otherwise. */
export function statusTone(status: EventRecord["status"]): "orange" | "teal" | "red" | "muted" {
  switch (status) {
    case "crashed":
      return "orange";
    case "failed":
    case "blocked":
      return "red";
    case "ok":
    case "resumed":
    case "reused":
      return "teal";
    default:
      return "muted";
  }
}

export function verdictLabel(verdict: string): string {
  switch (verdict) {
    case "pass":
      return "Pass";
    case "fail":
      return "Fail";
    case "inconclusive":
      return "Inconclusive";
    case "blocked":
      return "Blocked";
    default:
      return verdict;
  }
}

export const verdictTone = (verdict: string): "teal" | "red" | "muted" =>
  verdict === "pass" ? "teal" : verdict === "fail" ? "red" : "muted";

/** Only http(s) URLs become links; anything else (javascript:, data:) is shown as plain text. */
export function safeExternalUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}

export function detailValue(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return "null";
  return String(value);
}

export type Role = "Scout" | "Examiner" | "Maintainer";

/** The role that normally acts next after this event; null for controller, lab and other non-agent actors. */
export function nextRole(event: EventRecord): Role | null {
  switch (event.actor) {
    case "scout":
      return "Examiner";
    case "examiner":
      return event.status === "failed" || event.action.includes("reproduced") ? "Maintainer" : "Scout";
    case "maintainer":
      return "Examiner";
    default:
      return null;
  }
}

export function eventLabel(e: EventRecord): string {
  return `${e.actor} ${e.action} ${e.status} at ${formatClock(e.at)}`;
}
