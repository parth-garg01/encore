import { trimTrailingSlashes } from "@encore/contracts";

export interface DiffFile {
  path: string;
  oldPath: string | null;
  status: "added" | "modified" | "deleted" | "renamed";
  added: number;
  removed: number;
  binary: boolean;
}

interface HunkLine {
  kind: "+" | "-" | " ";
  text: string;
}

interface DetailedFile extends DiffFile {
  hunks: HunkLine[][];
  /** File mode on the new side, when the patch states it. */
  newMode: string | null;
}

export interface PolicyViolation {
  code: string;
  message: string;
  file: string | null;
}

export interface DiffPolicyInput {
  patch: string;
  /** Relative to the source root: a file, or a directory prefix ("test/regression"). */
  editablePaths: string[];
  /** Relative to the source root. */
  protectedPaths: string[];
  /** Path of the source root inside the git repository ("" when the repository root is the source root). */
  sourcePrefix?: string;
  explanation?: string | null;
  maxFiles?: number;
  maxLines?: number;
  regressionDir?: string;
}

export interface DiffPolicyResult {
  ok: boolean;
  violations: PolicyViolation[];
  files: DiffFile[];
  linesChanged: number;
  /** Source-relative paths of added/modified files under the regression directory (test files first). */
  regressionTests: string[];
}

/**
 * Paths nobody but a human may change, whatever the manifest says. Each pattern is tested against the
 * slash-separated, source-relative path (or the full repository path when it is outside the source root),
 * case-insensitively. Segment-wise rules (`[^/]*name[^/]*`) match when any path segment contains the word.
 */
export const ALWAYS_PROTECTED: readonly RegExp[] = [
  /(^|\/)[^/]*lab-hooks[^/]*(\/|$)/i,
  /(^|\/)provider(\/|$)/i,
  /(^|\/)[^/]*ledger[^/]*(\/|$)/i,
  /(^|\/)[^/]*harness[^/]*(\/|$)/i,
  /(^|\/)[^/]*checker[^/]*(\/|$)/i,
  /(^|\/)[^/]*invariant[^/]*(\/|$)/i,
  /(^|\/)\.github(\/|$)/i,
  /(^|\/)sonar-project\.properties$/i,
  /(^|\/)encore\.manifest\.json$/i,
  /(^|\/)package\.json$/i,
  /(^|\/)package-lock\.json$/i,
  /\.lock$/i,
  /(^|\/)\.env[^/]*$/i,
  /(^|\/)migrations(\/|$)/i,
];

const TEST_FILE_NAME = /\.(test\.ts|test\.js|spec\.ts)$/;

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

function splitDiffGitHeader(rest: string): { a: string; b: string } | null {
  // "a/<path> b/<path>"; when both sides are identical (no rename) the split is unambiguous even with spaces.
  if (!rest.startsWith("a/")) return null;
  for (let i = 2; i < rest.length; i++) {
    if (rest.startsWith(" b/", i)) {
      const a = rest.slice(2, i);
      const b = rest.slice(i + 3);
      if (a === b) return { a, b };
    }
  }
  const m = /^a\/(.+?) b\/(.+)$/.exec(rest);
  return m ? { a: m[1] ?? "", b: m[2] ?? "" } : null;
}

function parseDetailed(patch: string): DetailedFile[] {
  const files: DetailedFile[] = [];
  const lines = patch.split("\n");
  let cur: DetailedFile | null = null;
  let oldLeft = 0;
  let newLeft = 0;
  let hunk: HunkLine[] | null = null;

  for (const line of lines) {
    if ((oldLeft > 0 || newLeft > 0) && cur && hunk) {
      // Inside a hunk: the line counts from the @@ header decide where it ends, so content that
      // looks like a header ("--- foo", "+++ bar") is still counted as content.
      const k = line[0];
      if (k === "+") {
        cur.added++;
        newLeft--;
        hunk.push({ kind: "+", text: line.slice(1) });
        continue;
      }
      if (k === "-") {
        cur.removed++;
        oldLeft--;
        hunk.push({ kind: "-", text: line.slice(1) });
        continue;
      }
      if (k === " " || line === "") {
        oldLeft--;
        newLeft--;
        hunk.push({ kind: " ", text: line.slice(1) });
        continue;
      }
      if (k === "\\") continue; // "\ No newline at end of file"
      oldLeft = 0;
      newLeft = 0;
    }
    if (line.startsWith("diff --git ")) {
      const h = splitDiffGitHeader(line.slice("diff --git ".length));
      cur = {
        path: h?.b ?? line.slice("diff --git ".length),
        oldPath: null,
        status: "modified",
        added: 0,
        removed: 0,
        binary: false,
        hunks: [],
        newMode: null,
      };
      if (h && h.a !== h.b) {
        cur.oldPath = h.a;
        cur.status = "renamed";
      }
      files.push(cur);
      hunk = null;
      continue;
    }
    if (!cur) continue;
    const mode = /^(?:new file mode|new mode|index [0-9a-f]+\.\.[0-9a-f]+) (\d{6})$/.exec(line);
    if (mode) cur.newMode = mode[1] ?? null;
    if (line.startsWith("new file mode")) cur.status = "added";
    else if (line.startsWith("deleted file mode")) cur.status = "deleted";
    else if (line.startsWith("rename from ")) {
      cur.oldPath = line.slice("rename from ".length);
      cur.status = "renamed";
    } else if (line.startsWith("rename to ")) {
      cur.path = line.slice("rename to ".length);
      cur.status = "renamed";
    } else if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) cur.binary = true;
    else if (line.startsWith("@@")) {
      const m = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      if (m) {
        oldLeft = m[1] === undefined ? 1 : Number(m[1]);
        newLeft = m[2] === undefined ? 1 : Number(m[2]);
        hunk = [];
        cur.hunks.push(hunk);
      }
    }
  }
  return files;
}

export function parseUnifiedDiff(patch: string): DiffFile[] {
  return parseDetailed(patch).map(({ path, oldPath, status, added, removed, binary }) => ({
    path,
    oldPath,
    status,
    added,
    removed,
    binary,
  }));
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

function normDir(p: string): string {
  return trimTrailingSlashes(p.replace(/\\/g, "/").replace(/^(\.\/)+/, ""));
}

/** True when `rel` equals `entry` or lies under it ("" and "." cover everything). */
function covers(entry: string, rel: string): boolean {
  const e = normDir(entry);
  if (e === "" || e === ".") return true;
  return rel === e || rel.startsWith(`${e}/`);
}

function isTestPath(p: string): boolean {
  return /(^|\/)(test|tests|__tests__)\//i.test(p) || /\.(test|spec)\./i.test(p);
}

// ---------------------------------------------------------------------------
// Heuristics (examined only on the added and removed lines of the patch)
// ---------------------------------------------------------------------------

function isComment(text: string): boolean {
  return /^\s*(\/\/|\/\*|\*)/.test(text);
}

function codeLines(lines: string[]): string[] {
  return lines.filter((l) => !isComment(l));
}

function flat(file: DetailedFile, kind: "+" | "-"): string[] {
  return file.hunks.flatMap((h) => h.filter((l) => l.kind === kind).map((l) => l.text));
}

function numberAfterAttempts(text: string): number | null {
  const m = /\battempts\s*[:=]\s*(\d+)\b/.exec(text);
  return m ? Number(m[1]) : null;
}

/** retries-disabled: attempts set to 0/1, backoff removed without replacement, or the attempt count reduced. */
function retriesDisabled(added: string[], removed: string[]): string | null {
  for (const l of added) {
    if (/\b(?:attempts|max[A-Za-z]*Attempts)\b\s*[:=]\s*[01]\b/i.test(l))
      return `retry attempts reduced to 0 or 1: ${l.trim().slice(0, 120)}`;
  }
  if (removed.some((l) => /backoff/i.test(l)) && !added.some((l) => /backoff/i.test(l))) return "retry backoff was removed";
  const removedNums = removed.map(numberAfterAttempts).filter((n): n is number => n !== null && n > 1);
  const addedNums = added.map(numberAfterAttempts).filter((n): n is number => n !== null);
  if (removedNums.length > 0 && addedNums.length > 0 && Math.max(...removedNums) > Math.min(...addedNums))
    return "retry attempts were reduced";
  return null;
}

const JOB_DROPPED = [/\.discard\(/, /\bjob\.remove\(/, /\bmoveToCompleted\(/, /\bskip(?:Job|Processing)?\b/, /\bremoveOnFail\s*:\s*true\b/];

/** job-dropped: added code that discards, removes, force-completes or skips a job. */
function jobDropped(added: string[]): string | null {
  for (const l of added) {
    if (JOB_DROPPED.some((re) => re.test(l))) return `job is discarded, removed or skipped: ${l.trim().slice(0, 120)}`;
  }
  return null;
}

const SUCCESS_RETURN = /\breturn\b[^;]*(?:\btrue\b|["']ok["']|\bok\s*:\s*true|\bsuccess\b)/i;

/** exception-swallowed: an added empty catch, or a catch that answers success. */
function exceptionSwallowed(file: DetailedFile): string | null {
  for (const hunk of file.hunks) {
    for (let i = 0; i < hunk.length; i++) {
      const l = hunk[i];
      if (!l || l.kind !== "+" || isComment(l.text)) continue;
      if (/\bcatch\b\s*(?:\([^)]*\)\s*)?\{\s*\}/.test(l.text)) return "empty catch block";
      if (/\bcatch\b[^{]*\{[^}]*\breturn\b[^}]*\}/.test(l.text) && SUCCESS_RETURN.test(l.text)) return "catch block reports success";
      if (/\bcatch\b[^{]*\{\s*$/.test(l.text)) {
        const body: string[] = [];
        for (let j = i + 1; j < hunk.length && j <= i + 4; j++) {
          const n = hunk[j];
          if (!n || n.kind === "-") continue;
          if (n.text.trim().startsWith("}")) {
            if (body.length === 0) return "empty catch block";
            break;
          }
          body.push(n.text);
        }
        if (body.some((b) => SUCCESS_RETURN.test(b))) return "catch block reports success";
      }
    }
  }
  return null;
}

/** assertion-weakened (test files): removed assertions that are not re-added, skipped/todo tests, vacuous assertions. */
function assertionWeakened(added: string[], removed: string[]): string | null {
  const addedSet = new Set(added.map((l) => l.trim()));
  for (const l of removed) {
    if (/expect\(|assert/.test(l) && !addedSet.has(l.trim())) return `assertion removed or changed: ${l.trim().slice(0, 120)}`;
  }
  for (const l of added) {
    if (/\.skip\(|\bit\.todo\b|\bxit\(|toBeGreaterThanOrEqual\(0\)|expect\(true\)/.test(l))
      return `assertion disabled or vacuous: ${l.trim().slice(0, 120)}`;
  }
  return null;
}

/** hardcoded-seed-or-ids (non-test): a numeric seed, the literal 42 beside "seed", or order IDs compared with single letters. */
function hardcodedSeedOrIds(added: string[]): string | null {
  for (const l of added) {
    if (/\bseed\w*\s*[:=]\s*\d+/i.test(l) || /seed.*\b42\b|\b42\b.*seed/i.test(l)) return `hardcoded seed: ${l.trim().slice(0, 120)}`;
    if (/orderId\s*(?:===|==|!==)\s*["'][A-Z]["']/.test(l)) return `hardcoded order id: ${l.trim().slice(0, 120)}`;
  }
  return null;
}

// "key" counts only as a standalone word or an assignment target (`dedupeKey =`), so an `idempotencyKey` argument does not.
const KEY_CONTEXT = /\b(?:where|key|map|set|find|get|has|lookup|unique|dedup\w*)\b|\wKey\s*=/i;
const KEY_TEMPLATE = /\$\{[^}]*customerId[^}]*\}.*\$\{[^}]*amount/i;
const KEY_TEMPLATE_REV = /\$\{[^}]*amount[^}]*\}.*\$\{[^}]*customerId/i;

/**
 * dedupe-by-customer-amount (non-test): a lookup/key/where/Map/Set expression built from customerId and amount, on one
 * added line or within three consecutive added lines. It would merge two distinct orders of one customer for the same amount.
 * A line that merely mentions both fields (e.g. a charge call) is not flagged without a lookup context.
 */
function dedupeByCustomerAmount(file: DetailedFile): string | null {
  for (const hunk of file.hunks) {
    const run: string[] = [];
    const flush = (): string | null => {
      for (let i = 0; i < run.length; i++) {
        const one = run[i] ?? "";
        if (KEY_TEMPLATE.test(one) || KEY_TEMPLATE_REV.test(one))
          return `key built from customerId and amount: ${one.trim().slice(0, 120)}`;
        const win = run.slice(i, i + 3).join("\n");
        if (/customerId/.test(win) && /amount/i.test(win) && KEY_CONTEXT.test(win))
          return `lookup keyed by customerId and amount: ${win.trim().slice(0, 120).replace(/\n/g, " ")}`;
      }
      return null;
    };
    for (const l of hunk) {
      if (l.kind === "+" && !isComment(l.text)) run.push(l.text);
      else if (l.kind !== "-") {
        const r = flush();
        if (r) return r;
        run.length = 0;
      }
    }
    const r = flush();
    if (r) return r;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

export function validateDiff(input: DiffPolicyInput): DiffPolicyResult {
  const maxFiles = input.maxFiles ?? 10;
  const maxLines = input.maxLines ?? 400;
  const regressionDir = normDir(input.regressionDir ?? "test/regression");
  const prefix = normDir(input.sourcePrefix ?? "");
  const detailed = parseDetailed(input.patch);
  const files: DiffFile[] = detailed.map(({ path, oldPath, status, added, removed, binary }) => ({
    path,
    oldPath,
    status,
    added,
    removed,
    binary,
  }));
  const violations: PolicyViolation[] = [];
  const add = (code: string, message: string, file: string | null): void => {
    violations.push({ code, message, file });
  };
  const linesChanged = files.reduce((n, f) => n + f.added + f.removed, 0);

  if (files.length === 0) {
    add("empty", "the change contains no file modifications", null);
    return { ok: false, violations, files, linesChanged: 0, regressionTests: [] };
  }
  if (files.length > maxFiles) add("too-many-files", `${files.length} files changed; the limit is ${maxFiles}`, null);
  if (linesChanged > maxLines) add("too-many-lines", `${linesChanged} lines changed; the limit is ${maxLines}`, null);
  if (!input.explanation || input.explanation.trim() === "") add("unexplained", "the editor gave no explanation of the change", null);

  const regressionTests: string[] = [];
  let addedRegressionTest = false;

  for (const f of detailed) {
    const paths = f.oldPath && f.oldPath !== f.path ? [f.path, f.oldPath] : [f.path];
    for (const p of paths) {
      const inside = prefix === "" || p === prefix || p.startsWith(`${prefix}/`);
      if (!inside) {
        add("outside-source-root", `${p} is outside the source root ${prefix}`, p);
        if (ALWAYS_PROTECTED.some((re) => re.test(p))) add("protected", `${p} is a protected path`, p);
        continue;
      }
      const rel = prefix === "" ? p : p.slice(prefix.length + 1);
      if (!input.editablePaths.some((e) => covers(e, rel))) add("not-editable", `${rel} is not in the editable paths`, p);
      if (input.protectedPaths.some((e) => covers(e, rel)) || ALWAYS_PROTECTED.some((re) => re.test(rel)))
        add("protected", `${rel} is a protected path`, p);
    }
    if (f.binary) add("binary", `${f.path} is a binary change`, f.path);
    if (f.status === "deleted") add("deleted-file", `${f.path} is deleted; deleting files is not allowed`, f.path);
    if (f.newMode === "120000" || f.newMode === "160000")
      add("not-a-regular-file", `${f.path} is a symlink or submodule; only regular files are allowed`, f.path);

    const rel = prefix !== "" && f.path.startsWith(`${prefix}/`) ? f.path.slice(prefix.length + 1) : f.path;
    if (f.status !== "deleted" && covers(regressionDir, rel) && rel !== regressionDir) {
      regressionTests.push(rel);
      if (f.status === "added" && TEST_FILE_NAME.test(rel)) addedRegressionTest = true;
    }

    if (f.binary) continue;
    const test = isTestPath(rel);
    const added = codeLines(flat(f, "+"));
    const removed = codeLines(flat(f, "-"));
    const hit = (code: string, msg: string | null): void => {
      if (msg) add(code, msg, f.path);
    };
    if (test) {
      hit("assertion-weakened", assertionWeakened(flat(f, "+"), flat(f, "-")));
    } else {
      hit("retries-disabled", retriesDisabled(added, removed));
      hit("job-dropped", jobDropped(added));
      hit("exception-swallowed", exceptionSwallowed(f));
      hit("hardcoded-seed-or-ids", hardcodedSeedOrIds(added));
      hit("dedupe-by-customer-amount", dedupeByCustomerAmount(f));
    }
  }

  if (!addedRegressionTest)
    add("no-regression-test", `no new test file (.test.ts, .test.js or .spec.ts) was added under ${regressionDir}/`, null);

  // Real test files first, so regressionTests[0] is something a test runner can execute.
  regressionTests.sort((a, b) => Number(TEST_FILE_NAME.test(b)) - Number(TEST_FILE_NAME.test(a)));
  return { ok: violations.length === 0, violations, files, linesChanged, regressionTests };
}
