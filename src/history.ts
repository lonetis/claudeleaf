/** Mapping of Overleaf's raw history payloads to the SDK's types (pure, no network). */

import type { RawDiffChunk, RawFileChange, RawHistoryUpdate, RawLabel } from "./rest.js";
import type { DiffChunk, FileChange, HistoryLabel, HistoryUpdate } from "./types.js";

type RawUser = { first_name?: string; last_name?: string; email?: string };

export function displayName(u: RawUser): string {
  const name = [u.first_name, u.last_name].filter(Boolean).join(" ").trim();
  return name || u.email || "unknown";
}

export function toLabel(raw: RawLabel): HistoryLabel {
  return {
    id: raw.id,
    comment: raw.comment,
    version: raw.version,
    user: raw.user_display_name,
    createdAt: raw.created_at,
  };
}

const iso = (ts?: number): string => (ts === undefined ? "" : new Date(ts).toISOString());

export function toHistoryUpdate(raw: RawHistoryUpdate): HistoryUpdate {
  const ops = raw.project_ops ?? [];
  return {
    fromVersion: raw.fromV,
    toVersion: raw.toV,
    start: iso(raw.meta?.start_ts),
    end: iso(raw.meta?.end_ts),
    users: (raw.meta?.users ?? []).map(displayName),
    origin: raw.meta?.origin?.kind,
    edited: raw.pathnames ?? [],
    added: ops.flatMap((o) => (o.add ? [o.add.pathname] : [])),
    removed: ops.flatMap((o) => (o.remove ? [o.remove.pathname] : [])),
    renamed: ops.flatMap((o) => (o.rename ? [{ from: o.rename.pathname, to: o.rename.newPathname }] : [])),
    labels: (raw.labels ?? []).map(toLabel),
  };
}

/** Whether a history entry changed `path` (edited, added, removed or renamed from/to it). */
export function touches(u: HistoryUpdate, path: string): boolean {
  return (
    u.edited.includes(path) ||
    u.added.includes(path) ||
    u.removed.includes(path) ||
    u.renamed.some((r) => r.from === path || r.to === path)
  );
}

/**
 * Diff chunks with long unchanged stretches shortened to `context` characters on the side(s)
 * that touch a change, so a diff of a big file stays small. `context < 0` keeps everything.
 */
export function toChunks(raw: RawDiffChunk[], context = 80): DiffChunk[] {
  return raw.map((c, i) => {
    const users = c.meta?.users?.map(displayName);
    if (c.i !== undefined) return { type: "added", text: c.i, users };
    if (c.d !== undefined) return { type: "removed", text: c.d, users };
    let text = c.u ?? "";
    const keepHead = i > 0; // a change precedes this chunk
    const keepTail = i < raw.length - 1; // a change follows it
    const kept = (keepHead ? context : 0) + (keepTail ? context : 0);
    if (context >= 0 && text.length > kept + 40) {
      const head = keepHead ? text.slice(0, context) : "";
      const tail = keepTail ? text.slice(text.length - context) : "";
      text = `${head}\n…[${text.length - head.length - tail.length} unchanged characters]…\n${tail}`;
    }
    return { type: "unchanged", text };
  });
}

/** The file's text at the `from` side (`u` + `d` chunks) or the `to` side (`u` + `i`). */
export function sideText(raw: RawDiffChunk[], side: "from" | "to"): string {
  return raw.map((c) => c.u ?? (side === "to" ? c.i : c.d) ?? "").join("");
}

export function toFileChange(raw: RawFileChange): FileChange {
  return { path: raw.pathname, operation: raw.operation, newPath: raw.newPathname };
}
