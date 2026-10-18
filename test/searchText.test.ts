import { describe, expect, it } from "vitest";

import { EditError } from "../src/errors.js";
import { findMatches, globMatcher, lineStarts, locate, snippet } from "../src/searchText.js";
import { mapLimit, sleep } from "../src/util.js";

describe("findMatches", () => {
  it("finds literal, non-overlapping, case-sensitive matches by default", () => {
    expect(findMatches("aXbxAX", "X")).toEqual([{ index: 1, length: 1 }, { index: 5, length: 1 }]);
    expect(findMatches("aaaa", "aa")).toEqual([{ index: 0, length: 2 }, { index: 2, length: 2 }]);
  });

  it("treats regex metacharacters literally unless regex is set", () => {
    expect(findMatches("a.b a+b", "a.b")).toHaveLength(1);
    expect(findMatches("a.b axb", "a.b", { regex: true })).toHaveLength(2);
    expect(findMatches("x(1)", "(1)")).toEqual([{ index: 1, length: 3 }]);
  });

  it("supports case-insensitive search", () => {
    expect(findMatches("Foo foo FOO", "foo", { caseSensitive: false })).toHaveLength(3);
    expect(findMatches("Foo foo FOO", "foo")).toHaveLength(1);
  });

  it("anchors regexes at line boundaries and skips empty matches", () => {
    expect(findMatches("\\section{A}\ntext\n\\section{B}", "^\\\\section", { regex: true }).map((m) => m.index)).toEqual([0, 17]);
    expect(findMatches("abc", "x*", { regex: true })).toEqual([]);
    expect(findMatches("aab", "a*", { regex: true })).toEqual([{ index: 0, length: 2 }]);
  });

  it("honours the max", () => {
    expect(findMatches("a a a a", "a", {}, 2)).toHaveLength(2);
  });

  it("rejects an empty query and an invalid regex", () => {
    expect(() => findMatches("x", "")).toThrow(EditError);
    expect(() => findMatches("x", "(", { regex: true })).toThrow(/invalid regular expression/);
  });
});

describe("locate", () => {
  it("maps offsets to 0-based line and column", () => {
    const text = "ab\n\ncde";
    const starts = lineStarts(text);
    expect(starts).toEqual([0, 3, 4]);
    expect([0, 1, 2, 3, 4, 6].map((i) => locate(starts, i))).toEqual([[0, 0], [0, 1], [0, 2], [1, 0], [2, 0], [2, 2]]);
  });
});

describe("globMatcher", () => {
  it("matches a bare pattern against the file name in any folder", () => {
    const m = globMatcher("*.tex");
    expect([m("main.tex"), m("chapters/intro.tex"), m("refs.bib"), m("a.tex.bak")]).toEqual([true, true, false, false]);
  });

  it("anchors patterns with a slash to the full path", () => {
    const m = globMatcher("chapters/**");
    expect([m("chapters/a.tex"), m("chapters/deep/b.tex"), m("other/chapters/a.tex")]).toEqual([true, true, false]);
    const n = globMatcher("**/*.bib");
    expect([n("refs.bib"), n("x/y/refs.bib"), n("refs.tex")]).toEqual([true, true, false]);
    expect(globMatcher("a/?.tex")("a/b.tex")).toBe(true);
    expect(globMatcher("a/*.tex")("a/b/c.tex")).toBe(false);
  });
});

describe("snippet", () => {
  it("leaves short lines alone and windows long ones around the match", () => {
    expect(snippet("short", 0, 5)).toBe("short");
    const long = "x".repeat(500) + "NEEDLE" + "y".repeat(500);
    const s = snippet(long, 500, 6);
    expect(s).toContain("NEEDLE");
    expect(s.length).toBeLessThanOrEqual(302);
    expect(s.startsWith("…") && s.endsWith("…")).toBe(true);
  });
});

describe("mapLimit", () => {
  it("keeps input order and never exceeds the concurrency limit", async () => {
    let running = 0;
    let peak = 0;
    const out = await mapLimit([30, 10, 20, 5, 1, 15], 2, async (ms) => {
      peak = Math.max(peak, ++running);
      await sleep(ms);
      running--;
      return ms * 2;
    });
    expect(out).toEqual([60, 20, 40, 10, 2, 30]);
    expect(peak).toBe(2);
  });

  it("handles an empty list", async () => {
    expect(await mapLimit([], 4, async (x) => x)).toEqual([]);
  });
});
