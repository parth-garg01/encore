/**
 * Redaction for anything that is logged, streamed or published.
 * Conservative: removes known token shapes and long opaque secrets.
 */
const PATTERNS: Array<[RegExp, string]> = [
  [/\b(sk|rk|pk)-[A-Za-z0-9_-]{12,}\b/g, "[redacted-key]"],
  [/\bsk-ant-[A-Za-z0-9_-]{8,}\b/g, "[redacted-key]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[redacted-token]"],
  [/\bsqp_[A-Za-z0-9]{20,}\b/g, "[redacted-token]"],
  [/\bsqu_[A-Za-z0-9]{20,}\b/g, "[redacted-token]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[redacted-aws]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 [redacted]"],
  [/(password|passwd|secret|token|api[_-]?key)(["']?\s*[:=]\s*["']?)[^\s"',}]{4,}/gi, "$1$2[redacted]"],
  [/postgres(ql)?:\/\/[^:\s]+:[^@\s]+@/gi, "postgres://[redacted]@"],
  [/redis:\/\/[^:\s]*:[^@\s]+@/gi, "redis://[redacted]@"],
];

export function redact(text: string): string {
  let out = text;
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}

/** Strip control characters (except newline and tab) so logs render as plain text. */
export function plainText(text: string, max = 2000): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = redact(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
  return cleaned.length > max ? `${cleaned.slice(0, max)}…[truncated]` : cleaned;
}

export function sanitizeDetail(detail: Record<string, unknown>): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(detail)) {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(k)) continue;
    if (v === null || typeof v === "number" || typeof v === "boolean") out[k] = v;
    else if (typeof v === "string") out[k] = plainText(v);
    else if (v !== undefined) out[k] = plainText(JSON.stringify(v));
  }
  return out;
}
