/** LaTeX document outline: sectioning commands with the line range each section covers. */

export interface OutlineEntry {
  /** `part`, `chapter`, `section`, `subsection`, `subsubsection`, `paragraph` or `subparagraph`. */
  command: string;
  /** Nesting depth (part = 0 ... subparagraph = 6). */
  level: number;
  title: string;
  /** 0-based first line (the heading itself), as used by the line-based edit/read tools. */
  startLine: number;
  /** 0-based last line (inclusive): the line before the next heading of the same or higher level. */
  endLine: number;
}

const LEVELS = ["part", "chapter", "section", "subsection", "subsubsection", "paragraph", "subparagraph"];
const HEADING_RE = /\\(part|chapter|section|subsection|subsubsection|paragraph|subparagraph)\*?\s*(?:\[[^\]]*\])?\s*\{/g;

/** Text of the brace group whose `{` precedes `from`, or what is left of the line if unbalanced. */
function braceGroup(line: string, from: number): string {
  let depth = 1;
  for (let i = from; i < line.length; i++) {
    const c = line[i];
    if (c === "\\") i++; // skip the escaped character
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return line.slice(from, i);
  }
  return line.slice(from);
}

/** Index of the first unescaped `%` (start of a LaTeX comment), or -1. */
function commentStart(line: string): number {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\") i++;
    else if (line[i] === "%") return i;
  }
  return -1;
}

export function outline(lines: string[]): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  lines.forEach((raw, i) => {
    const cut = commentStart(raw);
    const line = cut === -1 ? raw : raw.slice(0, cut);
    HEADING_RE.lastIndex = 0;
    const m = HEADING_RE.exec(line);
    if (!m) return;
    entries.push({
      command: m[1],
      level: LEVELS.indexOf(m[1]),
      title: braceGroup(line, m.index + m[0].length).trim(),
      startLine: i,
      endLine: lines.length - 1,
    });
  });
  entries.forEach((e, idx) => {
    const next = entries.slice(idx + 1).find((n) => n.level <= e.level);
    if (next) e.endLine = next.startLine - 1;
  });
  return entries;
}
