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
});
