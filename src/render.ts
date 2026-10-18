/**
 * Rasterise PDF pages to PNG so an agent can look at a compiled document (layout problems,
 * figures off the page, clipped tables). Uses `mupdf` (WASM, no native binaries), an optional
 * dependency loaded lazily so the SDK/CLI/MCP start fast and still work without it.
 */

import { ClaudeleafError } from "./errors.js";

export interface RenderedPage {
  /** 1-based page number. */
  page: number;
  png: Uint8Array;
  width: number;
  height: number;
}

/**
 * Parse a page selection like `"1"`, `"2-4"` or `"1,3,5-6"` into sorted, de-duplicated 1-based
 * page numbers, clamped to `total`. Throws on syntax errors or when nothing is in range.
 */
export function parsePageSpec(spec: string, total: number): number[] {
  const pages = new Set<number>();
  for (const part of spec.split(",")) {
    const m = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(part);
    if (!m) throw new ClaudeleafError(`invalid page selection "${spec}" (use e.g. "1", "2-4" or "1,3,5-6")`);
    const from = Number(m[1]);
    const to = m[2] === undefined ? from : Number(m[2]);
    if (to < from) throw new ClaudeleafError(`invalid page range ${from}-${to} in "${spec}"`);
    for (let p = Math.max(from, 1); p <= Math.min(to, total); p++) pages.add(p);
  }
  if (pages.size === 0) throw new ClaudeleafError(`page selection "${spec}" is outside the document (${total} pages)`);
  return [...pages].sort((a, b) => a - b);
}

export async function pdfPageCount(pdf: Uint8Array): Promise<number> {
  const mupdf = await loadMupdf();
  return mupdf.Document.openDocument(pdf, "application/pdf").countPages();
}

/**
 * Render 1-based pages at `dpi` (72 = one pixel per PDF point). `pages` is either the list of
 * pages or a function choosing them once the page count is known (e.g. via {@link parsePageSpec}).
 */
export async function renderPdfPages(
  pdf: Uint8Array,
  pages: number[] | ((totalPages: number) => number[]),
  dpi = 100,
): Promise<{ totalPages: number; pages: RenderedPage[] }> {
  const mupdf = await loadMupdf();
  const doc = mupdf.Document.openDocument(pdf, "application/pdf");
  const totalPages = doc.countPages();
  const wanted = typeof pages === "function" ? pages(totalPages) : pages;
  const scale = dpi / 72;
  const out: RenderedPage[] = [];
  for (const n of wanted) {
    if (n < 1 || n > totalPages) continue;
    const page = doc.loadPage(n - 1);
    const pix = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true);
    out.push({ page: n, png: pix.asPNG(), width: pix.getWidth(), height: pix.getHeight() });
    pix.destroy();
    page.destroy();
  }
  doc.destroy();
  return { totalPages, pages: out };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadMupdf(): Promise<any> {
  try {
    return await import("mupdf");
  } catch {
    throw new ClaudeleafError(
      "rendering PDFs needs the optional 'mupdf' package; install it with `npm install mupdf` " +
        "(or reinstall claudeleaf without --omit=optional)",
    );
  }
}
