/**
 * Pull the first JSON object out of model text: prefers fenced blocks, tolerates prose around the
 * object, and matches braces string-aware so braces inside string values do not confuse it.
 * Throws when no parsable object is present.
 */
export function extractJson(text: string): unknown {
  const candidates: string[] = [];
  for (const m of text.matchAll(/```[A-Za-z]*[ \t]*\r?\n?([\s\S]*?)```/g)) {
    if (m[1] !== undefined) candidates.push(m[1]);
  }
  candidates.push(text);
  for (const candidate of candidates) {
    const found = firstObject(candidate);
    if (found !== undefined) return found;
  }
  throw new Error("no JSON object found in model output");
}

function firstObject(text: string): unknown {
  let from = 0;
  for (;;) {
    const start = text.indexOf("{", from);
    if (start < 0) return undefined;
    const end = matchingBrace(text, start);
    if (end < 0) return undefined;
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      from = end + 1;
    }
  }
}

/** Index of the brace closing the one at `start`, or -1 when unbalanced. */
function matchingBrace(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}
