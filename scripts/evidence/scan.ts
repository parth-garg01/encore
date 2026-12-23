// Last gate before publication: looks at the final bytes of every exported file, whatever the exporter thinks it wrote.
// Any hit stops the export. Hits name the rule, file and line, never the matched text, so that a log cannot leak it.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { basename } from "node:path";
import { parseEnv } from "node:util";

export interface Hit {
  file: string;
  line: number;
  rule: string;
}

export interface PrivateTerms {
  /** User name, host name, Git name and email: matched as whole words, ignoring case. */
  identity: string[];
  /** Values of local credentials: matched exactly, anywhere. */
  secrets: string[];
}

const ALLOWED_FILE = /^(events\.jsonl|(manifest|report|recovery|digests)\.json|report\.(md|html)|SHA256SUMS|(cases|repairs)\/[A-Za-z0-9_./-]+\.(json|diff))$/;

const RULES: [string, RegExp][] = [
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY/],
  ["API key", /\b(sk|rk|pk)[-_](ant-|live_|test_|proj-)?[A-Za-z0-9_-]{16,}/],
  ["GitHub token", /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/],
  ["Sonar token", /\bsq[abpu]_[A-Za-z0-9]{20,}/],
  ["AWS key", /\b(AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["Google key", /\bAIza[A-Za-z0-9_-]{30,}/],
  ["Slack token", /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/],
  ["npm token", /\bnpm_[A-Za-z0-9]{30,}/],
  ["JSON web token", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ["authorization header", /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/i],
  // The scheme is a lookbehind, so that only "://" starts a match and a long line without one is read once.
  ["credentials in a URL", /(?<=[a-z][a-z0-9+.-]*):\/\/[^\s/:@"']*:[^\s/@"']+@/i],
  // A literal value with a digit; `token: string` or `const token = next()` in a patch is not a secret.
  ["secret assignment", /(password|passwd|secret|token|api[_-]?key)\w*["']?\s*[:=]\s*["'`]?(?=[^\s"'`,;)]*\d)[A-Za-z0-9_./+=!@#$%^&*-]{8,}/i],
  ["home or temporary path", /(\/Users\/|\/home\/|\/root\/|\/private\/|\/var\/folders\/|[A-Za-z]:\\+Users\\)/],
  ["local home shorthand", /(^|[\s"'`(=])~\/[A-Za-z0-9_.-]/],
  // Fields that exist only in checkpoints, provider results and lab databases.
  ["raw provider or checkpoint field", /"(raw|messages|final_text|sessionId|session_id|usage|manifestPath|sourceDir|workerIdentity|workerPid)"\s*:\s*[^n\s]/],
];
/** From the @ on: the rule needs the domain only, and every @ with a name before it is examined. */
const EMAIL = /(?<=[A-Za-z0-9._%+-])@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
/** Reserved for tests (RFC 6761). A patch is published byte for byte, so its synthetic addresses may stay. */
const SYNTHETIC_EMAIL = /@example\.test$/;

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function scanFile(file: string, content: Buffer, terms: PrivateTerms): Hit[] {
  const hits: Hit[] = [];
  if (!ALLOWED_FILE.test(file) || file.split("/").includes("..")) hits.push({ file, line: 0, rule: "file is not on the allowlist" });
  if (content.subarray(0, 15).toString("latin1") === "SQLite format 3" || content.includes(0)) {
    hits.push({ file, line: 0, rule: "binary or SQLite content" });
    return hits;
  }
  const identity = terms.identity.filter((t) => t.length >= 3).map((t) => new RegExp(`(?<![A-Za-z0-9])${escapeRe(t)}(?![A-Za-z0-9])`, "i"));
  content
    .toString("utf8")
    .split("\n")
    .forEach((text, i) => {
      const add = (rule: string): void => void hits.push({ file, line: i + 1, rule });
      for (const [rule, re] of RULES) if (re.test(text)) add(rule);
      const emails = text.match(EMAIL) ?? [];
      if (emails.some((e) => !(file.endsWith(".diff") && SYNTHETIC_EMAIL.test(e)))) add("email address");
      if (identity.some((re) => re.test(text))) add("user, host or Git identity");
      if (terms.secrets.some((s) => s.length >= 8 && text.includes(s))) add("value of a local credential");
    });
  return hits;
}

const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)/i;

function git(key: string): string {
  try {
    return execFileSync("git", ["config", "--get", key], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

/** Shared machine accounts, such as `runner` on GitHub. They name nobody, and the words are common in the evidence. */
const GENERIC_ACCOUNTS = new Set(["runner", "root", "user", "admin", "ubuntu", "node"]);

/** What must never be published from this machine. Values stay in memory. */
export function localPrivateTerms(env: NodeJS.ProcessEnv, envFiles: string[], extraIdentity: string[] = []): PrivateTerms {
  const secrets = new Set<string>();
  const collect = (vars: Record<string, string | undefined>): void => {
    for (const [name, value] of Object.entries(vars)) if (value && value.trim().length >= 8 && SECRET_NAME.test(name)) secrets.add(value.trim());
  };
  collect(env);
  for (const file of envFiles) if (existsSync(file)) collect(parseEnv(readFileSync(file, "utf8")) as Record<string, string>);
  const host = hostname();
  // Only account names can be generic. Paths of these accounts are still caught by the path rule.
  const accounts = [userInfo().username, basename(homedir())].filter((name) => !GENERIC_ACCOUNTS.has(name.toLowerCase()));
  const identity = [...accounts, host, host.split(".")[0] ?? "", git("user.name"), git("user.email"), ...extraIdentity];
  return { identity: [...new Set(identity.filter(Boolean))], secrets: [...secrets] };
}
