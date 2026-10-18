import { describe, expect, it } from "vitest";

import { parsePageSpec, renderPdfPages } from "../src/render.js";

describe("parsePageSpec", () => {
  it("parses single pages, ranges and lists", () => {
    expect(parsePageSpec("2", 10)).toEqual([2]);
    expect(parsePageSpec("2-4", 10)).toEqual([2, 3, 4]);
    expect(parsePageSpec("1, 3 ,5-6", 10)).toEqual([1, 3, 5, 6]);
  });

  it("sorts, de-duplicates and clamps to the document", () => {
    expect(parsePageSpec("5,1-3,2", 10)).toEqual([1, 2, 3, 5]);
    expect(parsePageSpec("3-99", 5)).toEqual([3, 4, 5]);
  });

  it("rejects malformed or out-of-range selections", () => {
    expect(() => parsePageSpec("", 3)).toThrow(/invalid page selection/);
    expect(() => parsePageSpec("a-b", 3)).toThrow(/invalid page selection/);
    expect(() => parsePageSpec("4-2", 9)).toThrow(/invalid page range/);
    expect(() => parsePageSpec("7", 3)).toThrow(/outside the document/);
  });
});

// A hand-written one-page PDF (200x100 pt); mupdf repairs the missing xref table.
const MINIMAL_PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n" +
    "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
);

describe("renderPdfPages", () => {
  it("renders a page to a PNG of the expected size", async () => {
    const r = await renderPdfPages(MINIMAL_PDF, [1], 72);
    expect(r.totalPages).toBe(1);
    expect(r.pages).toHaveLength(1);
    expect([r.pages[0].width, r.pages[0].height]).toEqual([200, 100]);
    expect(Buffer.from(r.pages[0].png.subarray(0, 4)).toString("hex")).toBe("89504e47"); // PNG signature
  });

  it("scales with dpi and lets a function pick pages once the count is known", async () => {
    const r = await renderPdfPages(MINIMAL_PDF, (total) => parsePageSpec("1-9", total), 144);
    expect(r.pages.map((p) => p.page)).toEqual([1]);
    expect([r.pages[0].width, r.pages[0].height]).toEqual([400, 200]);
  });

  it("skips pages that do not exist", async () => {
    expect((await renderPdfPages(MINIMAL_PDF, [0, 2, 9], 72)).pages).toEqual([]);
  });
});
