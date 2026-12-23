import { describe, expect, it } from "vitest";
import { extractJson } from "../src/index.ts";

describe("extractJson", () => {
  it("reads a fenced json block", () => {
    expect(extractJson('Here you go:\n```json\n{"a": 1, "b": [true]}\n```\nDone.')).toEqual({ a: 1, b: [true] });
  });

  it("reads an unlabelled fence", () => {
    expect(extractJson('```\n{"a": 2}\n```')).toEqual({ a: 2 });
  });

  it("finds an object surrounded by prose", () => {
    expect(extractJson('Sure! {"hook":"H2","n":3} hope that helps')).toEqual({ hook: "H2", n: 3 });
  });

  it("is not fooled by braces inside strings", () => {
    const text = 'x {"reason":"close } and open { and \\" quote {","nested":{"k":"}"}} tail }';
    expect(extractJson(text)).toEqual({ reason: 'close } and open { and " quote {', nested: { k: "}" } });
  });

  it("skips a malformed object and returns the next valid one", () => {
    expect(extractJson('{not json} then {"ok": true}')).toEqual({ ok: true });
  });

  it("throws when there is no JSON object", () => {
    expect(() => extractJson("no braces here")).toThrow(/no JSON/);
    expect(() => extractJson('{"unterminated": ')).toThrow(/no JSON/);
    expect(() => extractJson("")).toThrow();
  });

  it.each([
    ["a language tag with Windows line ends", '```json \r\n{"a":1}\r\n```', { a: 1 }],
    ["the second block when the first has no object", '```\nnone\n```\n```JSON\n{"a":2}```', { a: 2 }],
    ["an unclosed fence", 'x ```json\n{"a":3}', { a: 3 }],
    ["four backticks", '````json\n{"a":4}\n````', { a: 4 }],
  ])("reads %s", (_, text, expected) => {
    expect(extractJson(text)).toEqual(expected);
  });

  it("answers in linear time for a long unclosed fence", () => {
    const started = performance.now();
    expect(() => extractJson(`\`\`\`${"a".repeat(200_000)}`)).toThrow(/no JSON/);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
