import { describe, expect, it } from "vitest";

import { outline } from "../src/outline.js";

describe("outline", () => {
  const src = [
    "\\documentclass{article}", // 0
    "\\begin{document}", // 1
    "\\section{Intro}", // 2
    "text", // 3
    "% \\section{Commented out}", // 4
    "\\subsection*{A {nested} title}", // 5
    "more", // 6
    "\\section[short]{Methods} % trailing \\section{no}", // 7
    "body", // 8
    "\\end{document}", // 9
  ];

  it("finds headings with levels and titles, ignoring comments", () => {
    const o = outline(src);
    expect(o.map((e) => [e.command, e.title, e.startLine])).toEqual([
      ["section", "Intro", 2],
      ["subsection", "A {nested} title", 5],
      ["section", "Methods", 7],
    ]);
  });

  it("ends a section before the next heading of the same or higher level", () => {
    const o = outline(src);
    expect(o[0].endLine).toBe(6); // the subsection stays inside Intro
    expect(o[1].endLine).toBe(6);
    expect(o[2].endLine).toBe(9); // last section runs to the end
  });

  it("returns nothing for a document without headings", () => {
    expect(outline(["just text"])).toEqual([]);
  });
});
