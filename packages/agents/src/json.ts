/**
 * Pull the first JSON object out of model text: prefers fenced blocks, tolerates prose around the
 * object, and matches braces string-aware so braces inside string values do not confuse it.
 * Throws when no parsable object is present.
 */
export function extractJson(text: string): unknown {
  const candidates: string[] = [];
  for (const block of fencedBlocks(text)) candidates.push(block);
  candidates.push(text);
  for (const candidate of candidates) {
    const found = firstObject(candidate);
    if (found !== undefined) return found;
  }
  throw new Error("no JSON object found in model output");
}

/** Text between pairs of ``` without the language tag. Model output can hold an unclosed fence, so no regex scans for the end. */
function fencedBlocks(text: string): string[] {
  const blocks: string[] = [];
  let open = text.indexOf("```");
  while (open >= 0) {
    const close = text.indexOf("```", open + 3);
    if (close < 0) break;
    blocks.push(text.slice(open + 3, close).replace(/^[A-Za-z]*[ \t]*\r?\n?/, ""));
    open = text.indexOf("```", close + 3);
  }
  return blocks;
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
