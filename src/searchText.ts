/** Text search used by the document and project search tools (pure, no network). */

import { EditError } from "./errors.js";

export interface MatchOptions {
  /** Treat `query` as a JavaScript regular expression (default: a literal string). */
  regex?: boolean;
  /** Default true. */
  caseSensitive?: boolean;
}

export interface TextMatch {
  /** Character offset into the `\n`-joined text. */
  index: number;
  length: number;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Every non-overlapping match of `query` in `text`, up to `max`. Regexes run with `^`/`$` matching
 * at line boundaries; empty matches are skipped.
 */
export function findMatches(text: string, query: string, opts: MatchOptions = {}, max = Infinity): TextMatch[] {
  if (!query) throw new EditError("'query' must be a non-empty string");
  let re: RegExp;
  try {
    re = new RegExp(opts.regex ? query : escapeRegExp(query), "g" + (opts.caseSensitive === false ? "i" : "") + (opts.regex ? "m" : ""));
  } catch (e) {
    throw new EditError(`invalid regular expression: ${(e as Error).message}`);
  }
  const out: TextMatch[] = [];
  for (let m = re.exec(text); m !== null && out.length < max; m = re.exec(text)) {
    if (m[0].length === 0) {
      re.lastIndex++; // an empty match would loop forever
      continue;
    }
    out.push({ index: m.index, length: m[0].length });
  }
  return out;
}

/** Start offset of every line of `text`. */
export function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return starts;
}

/** 0-based [line, column] of `index`, given the result of {@link lineStarts}. */
export function locate(starts: number[], index: number): [number, number] {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= index) lo = mid;
    else hi = mid - 1;
  }
  return [lo, index - starts[lo]];
}

/**
 * A glob (`*`, `**`, `?`) as a path predicate. A pattern without `/` matches the file name in any
 * folder (`*.tex` finds `chapters/a.tex`), like grep's --include.
 */
export function globMatcher(glob: string): (path: string) => boolean {
  let src = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") {
        src += "(?:.*/)?";
        i += 2;
      } else {
        src += ".*";
        i += 1;
      }
    } else if (c === "*") src += "[^/]*";
    else if (c === "?") src += "[^/]";
    else src += escapeRegExp(c);
  }
  const re = new RegExp(`^${src}$`);
  const anywhere = !glob.includes("/");
  return (path) => re.test(anywhere ? path.slice(path.lastIndexOf("/") + 1) : path);
}

/** A line shortened to a window around the match, so long lines do not flood the output. */
export function snippet(line: string, column: number, length: number, max = 300): string {
  if (line.length <= max) return line;
  const start = Math.max(0, Math.min(column - Math.floor((max - length) / 2), line.length - max));
  return (start > 0 ? "…" : "") + line.slice(start, start + max) + (start + max < line.length ? "…" : "");
}
