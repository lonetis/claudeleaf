/**
 * Per-project session: the realtime connection, project tree, and editing for one project.
 *
 * The account-level {@link OverleafClient} creates and caches one of these per project.
 *
 * Reliability model (single-threaded / event-driven):
 * - Edits are serialized per document with a {@link Mutex}; the op-builder closure is
 *   re-run against the freshly-synced text on each attempt, so an edit recovers across a
 *   reconnect.
 * - A fresh connection re-joins the *project* but not the docs, so each Document records
 *   the connection generation it was joined on and is re-joined before an edit/read.
 * - Edits are confirmed by the op-less `otUpdateApplied` echo (resolved in the event
 *   handler), not just sent - no silent loss. A not-transmitted frame is retried; an
 *   ambiguous mid-flight drop resyncs and raises rather than risk a duplicate.
 * - Remote ops and resyncs run through the same per-doc mutex (queued behind any
 *   in-flight edit).
 */

import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";

import { SessionManager } from "./auth.js";
import type { Config } from "./config.js";
import { Document } from "./document.js";
import {
  ClaudeleafError,
  ConnectionError,
  DocumentNotFoundError,
  EditConflictError,
  EditError,
  NotTransmittedError,
  TrackedChangeConflictError,
} from "./errors.js";
import { parseLatexLog } from "./logParser.js";
import { toFileChange, toChunks, toHistoryUpdate, toLabel, sideText, touches } from "./history.js";
import { outline, type OutlineEntry } from "./outline.js";
import { MAX_UPLOAD_BYTES, mimeFor } from "./files.js";
import * as ot from "./ot.js";
import { RealtimeConnection } from "./realtime.js";
import { RestClient, type RawThread } from "./rest.js";
import type {
  Comment,
  CompileOptions,
  CompileResult,
  ConnectedUser,
  Entity,
  OutputFile,
  ProjectInfo,
  FileChange,
  FileMatches,
  FolderInfo,
  HistoryLabel,
  HistoryPage,
  ProjectSearchOptions,
  ProjectSearchResult,
  SearchMatch,
  TrackedChange,
} from "./types.js";
import { COMPILERS } from "./types.js";
import { findMatches, globMatcher, lineStarts, locate, snippet, type MatchOptions } from "./searchText.js";
import { findConflicts, foreignChanges, parseChanges, type ParsedChange } from "./trackedChanges.js";
import { Deferred, Mutex, mapLimit, sleep } from "./util.js";

const TREE_EVENTS = new Set([
  "reciveNewDoc",
  "reciveNewFile",
  "reciveNewFolder",
  "removeEntity",
  "reciveEntityRename",
  "reciveEntityMove",
]);

/** Realtime events that carry a changed project setting as their single argument. */
const SETTING_EVENTS: Record<string, string> = {
  compilerUpdated: "compiler",
  rootDocUpdated: "rootDoc_id",
  imageNameUpdated: "imageName",
};

type OpBuilder = (doc: Document) => { op: ot.Op; cursor: number | null };
type ConfirmResult = { status: "confirmed"; version?: number } | { status: "dropped" | "timeout" };

/**
 * Options common to every edit. `trackChanges` submits the edit as an Overleaf tracked
 * change (a review-mode suggestion) rather than a direct edit: inserts become tracked
 * insertions and deletes become tracked deletions (the removed text is kept, struck through,
 * until a human accepts or rejects it). Requires track changes to be available on the
 * project (a premium feature); the server records the change and attributes it to the
 * signed-in user.
 */
export interface EditOptions {
  trackChanges?: boolean;
  /**
   * Allow the edit to change text inside a co-author's pending tracked change. By default an
   * edit that would touch someone else's suggestion is refused with a
   * {@link TrackedChangeConflictError} before anything is sent, because it would silently
   * alter or remove that suggestion (Overleaf reports a removed insertion to its author as
   * "rejected"). Suggestions by the signed-in user are never protected: editing inside one's
   * own suggestion extends or shrinks it, as in the editor. The check re-joins the document
   * before each edit to read fresh ranges.
   */
  overwriteTrackedChanges?: boolean;
  /**
   * Optimistic lock: refuse the edit with {@link EditConflictError} unless the document is
   * still at this version.
   */
  expectedVersion?: number;
}

interface PendingEdit {
  deferred: Deferred<number | undefined>;
  baseVersion: number;
}

/** A comment range as returned by `joinDoc {encodeRanges:true}`. */
interface RawCommentRange {
  id?: string;
  op?: { p?: number; c?: string; t?: string };
}

/** The ranges a `joinDoc {encodeRanges:true}` ack carries alongside the document. */
interface DocRanges {
  comments?: RawCommentRange[];
  changes?: unknown;
}

export class ProjectSession {
  private readonly rt: RealtimeConnection;
  private readonly rest: RestClient;

  private project: Record<string, any> = {};
  private entities: Entity[] = [];
  private rootFolderId: string | null = null;
  /** Pause between compile attempts rejected as too-recently-compiled (overridable in tests). */
  compileRetryDelayMs = 1500;

  private readonly docs = new Map<string, Document>();
  private readonly mutexes = new Map<string, Mutex>();
  private readonly pending = new Map<string, PendingEdit>();

  constructor(
    private readonly config: Config,
    sessions: SessionManager,
    private readonly projectId: string,
    private readonly nameHint?: string,
  ) {
    this.rt = new RealtimeConnection(config, (force) => sessions.cookies(force), projectId);
    this.rest = new RestClient(config, sessions, projectId);
  }

  // -- lifecycle --------------------------------------------------------
  async connect(): Promise<this> {
    this.rt.addHandler((name, args) => this.onEvent(name, args));
    this.rt.onReconnect = () => this.onReconnect();
    const project = await this.rt.connect();
    this.ingestProject(project);
    return this;
  }

  close(): void {
    this.rt.close();
  }

  // -- metadata ---------------------------------------------------------
  get id(): string {
    return this.projectId;
  }

  get projectName(): string {
    return (this.project.name as string) ?? this.nameHint ?? "";
  }

  get isAlive(): boolean {
    return !this.rt.isFatal;
  }

  projectInfo(): ProjectInfo {
    const p = this.project;
    const owner = (p.owner as Record<string, any>) ?? {};
    return {
      id: (p._id as string) ?? this.projectId,
      name: (p.name as string) ?? "",
      rootDocId: p.rootDoc_id as string | undefined,
      rootDoc: this.entities.find((e) => e.id === p.rootDoc_id)?.path,
      compiler: p.compiler as string | undefined,
      imageName: p.imageName as string | undefined,
      owner: owner.email as string | undefined,
      members: ((p.members as Record<string, any>[]) ?? []).map((m) => m.email),
      publicAccessLevel: p.publicAccesLevel as string | undefined,
    };
  }

  listDocuments(includeFiles = false): Entity[] {
    return this.entities
      .filter((e) => includeFiles || e.type === "doc")
      .map((e) => ({ id: e.id, path: e.path, name: e.name, type: e.type }));
  }

  /** Every folder of the project (root excluded), with its full path. */
  listFolders(): FolderInfo[] {
    return this.allFolders().map(({ node, path }) => ({ id: node._id as string, name: node.name as string, path }));
  }

  // -- reading ----------------------------------------------------------
  async readDocument(path: string): Promise<string> {
    return (await this.openDoc(path)).text;
  }

  async getLines(path: string): Promise<string[]> {
    return (await this.openDoc(path)).lines;
  }

  async documentVersion(path: string): Promise<number> {
    return (await this.openDoc(path)).version;
  }

  /** Read lines `startLine..endLine` (0-based, inclusive; `endLine` is clamped to the last line). */
  async readLines(
    path: string,
    startLine: number,
    endLine?: number,
  ): Promise<{ path: string; version: number; startLine: number; endLine: number; totalLines: number; text: string }> {
    const doc = await this.openDoc(path);
    const lines = doc.lines;
    if (startLine < 0 || startLine >= lines.length) {
      throw new EditError(`startLine ${startLine} out of range (document has ${lines.length} lines)`);
    }
    const last = Math.min(endLine ?? lines.length - 1, lines.length - 1);
    if (last < startLine) throw new EditError(`endLine ${endLine} is before startLine ${startLine}`);
    return {
      path: doc.path,
      version: doc.version,
      startLine,
      endLine: last,
      totalLines: lines.length,
      text: lines.slice(startLine, last + 1).join("\n"),
    };
  }

  /** Sectioning commands of a document with the line range each section spans (0-based). */
  async outline(path: string): Promise<OutlineEntry[]> {
    return outline((await this.openDoc(path)).lines);
  }

  async search(
    path: string,
    query: string,
    opts: MatchOptions = {},
  ): Promise<{ offset: number; line: number; column: number; length: number }[]> {
    if (!query) throw new EditError("'query' must be a non-empty string");
    const doc = await this.openDoc(path);
    const starts = lineStarts(doc.text);
    return findMatches(doc.text, query, opts).map((m) => {
      const [line, column] = locate(starts, m.index);
      return { offset: m.index, line, column, length: m.length };
    });
  }

  /**
   * Search every document of the project (or those matching `glob`). Documents are read through
   * the realtime channel, so the text is current - including edits made a moment ago - and no
   * binary files (images, PDFs) are downloaded. Matching is per document, in path order.
   */
  async searchProject(query: string, opts: ProjectSearchOptions = {}): Promise<ProjectSearchResult> {
    const context = Math.min(Math.max(Math.trunc(opts.context ?? 0), 0), 5);
    const maxMatches = Math.min(Math.max(Math.trunc(opts.maxMatches ?? 100), 1), 1000);
    findMatches("", query, opts); // validate the query / regex before reading anything
    const inScope = opts.glob ? globMatcher(opts.glob) : () => true;
    const docs = this.entities
      .filter((e) => e.type === "doc" && inScope(e.path))
      .sort((a, b) => a.path.localeCompare(b.path));

    const errors: { path: string; error: string }[] = [];
    const texts = await mapLimit(docs, 6, async (e) => {
      try {
        return { path: e.path, text: await this.readDocument(e.path) };
      } catch (err) {
        errors.push({ path: e.path, error: String(err instanceof Error ? err.message : err) });
        return null;
      }
    });

    const files: FileMatches[] = [];
    let total = 0;
    let truncated = false;
    let searched = 0;
    for (const t of texts) {
      if (!t) continue;
      searched++;
      if (total >= maxMatches) {
        if (findMatches(t.text, query, opts, 1).length) truncated = true;
        continue;
      }
      const found = findMatches(t.text, query, opts, maxMatches - total + 1);
      if (found.length === 0) continue;
      const lines = t.text.split("\n");
      const starts = lineStarts(t.text);
      const matches: SearchMatch[] = [];
      for (const m of found) {
        if (total >= maxMatches) {
          truncated = true;
          break;
        }
        const [line, column] = locate(starts, m.index);
        const match: SearchMatch = { line, column, length: m.length, text: snippet(lines[line], column, m.length) };
        if (context > 0) {
          match.before = lines.slice(Math.max(0, line - context), line).map((l) => snippet(l, 0, 0));
          match.after = lines.slice(line + 1, line + 1 + context).map((l) => snippet(l, 0, 0));
        }
        matches.push(match);
        total++;
      }
      files.push({ path: t.path, matches });
    }
    return { query, files, totalMatches: total, filesSearched: searched, truncated, errors };
  }

  // -- editing ----------------------------------------------------------
  async insertAt(path: string, offset: number, text: string, opts: EditOptions = {}): Promise<Document> {
    const doc = await this.openDoc(path);
    return this.submit(doc, (d) => {
      const pos = clamp(offset, d.length);
      return { op: [ot.insert(pos, text)], cursor: pos + text.length };
    }, opts);
  }

  async insert(path: string, line: number, column: number, text: string, opts: EditOptions = {}): Promise<Document> {
    if (line < 0 || column < 0) {
      throw new EditError(`line and column must be non-negative (got ${line}:${column})`);
    }
    const doc = await this.openDoc(path);
    return this.submit(doc, (d) => {
      const pos = d.rowcolToOffset(line, column);
      return { op: [ot.insert(pos, text)], cursor: pos + text.length };
    }, opts);
  }

  async append(path: string, text: string, opts: EditOptions = {}): Promise<Document> {
    const doc = await this.openDoc(path);
    return this.submit(doc, (d) => {
      let addition = text;
      if (d.text && !d.text.endsWith("\n") && !addition.startsWith("\n")) addition = "\n" + addition;
      return { op: [ot.insert(d.length, addition)], cursor: d.length + addition.length };
    }, opts);
  }

  async deleteRange(path: string, start: number, end: number, opts: EditOptions = {}): Promise<Document> {
    const doc = await this.openDoc(path);
    return this.submit(doc, (d) => {
      const [s, e] = validateRange(d, start, end);
      if (s === e) return { op: [], cursor: s };
      return { op: [ot.del(s, d.text.slice(s, e))], cursor: s };
    }, opts);
  }

  async replaceRange(path: string, start: number, end: number, text: string, opts: EditOptions = {}): Promise<Document> {
    const doc = await this.openDoc(path);
    return this.submit(doc, (d) => {
      const [s, e] = validateRange(d, start, end);
      const op: ot.Op = [];
      if (e > s) op.push(ot.del(s, d.text.slice(s, e)));
      if (text) op.push(ot.insert(s, text));
      return { op, cursor: s + text.length };
    }, opts);
  }

  async replaceText(path: string, oldStr: string, newStr: string, count = 0, opts: EditOptions = {}): Promise<number> {
    if (!oldStr) throw new EditError("'old' must be a non-empty string");
    const doc = await this.openDoc(path);
    let replaced = 0;
    await this.submit(doc, (d) => {
      const positions: number[] = [];
      let start = 0;
      for (;;) {
        const idx = d.text.indexOf(oldStr, start);
        if (idx === -1) break;
        positions.push(idx);
        start = idx + oldStr.length;
        if (count && positions.length >= count) break;
      }
      replaced = positions.length;
      if (positions.length === 0) return { op: [], cursor: 0 };
      const op: ot.Op = [];
      for (const idx of [...positions].reverse()) {
        op.push(ot.del(idx, oldStr));
        if (newStr) op.push(ot.insert(idx, newStr));
      }
      return { op, cursor: positions[positions.length - 1] + newStr.length };
    }, opts);
    return replaced;
  }

  async setText(path: string, newText: string, opts: EditOptions = {}): Promise<Document> {
    const doc = await this.openDoc(path);
    return this.submit(doc, (d) => ({ op: ot.diffToOp(d.text, newText), cursor: newText.length }), opts);
  }

  async deleteLines(path: string, startLine: number, endLine: number, opts: EditOptions = {}): Promise<Document> {
    const doc = await this.openDoc(path);
    return this.submit(doc, (d) => {
      const lines = d.lines;
      if (startLine < 0 || startLine >= lines.length) {
        throw new EditError(`startLine ${startLine} out of range`);
      }
      const last = Math.min(endLine, lines.length - 1);
      let start = d.rowcolToOffset(startLine, 0);
      let end: number;
      if (last + 1 < lines.length) {
        end = d.rowcolToOffset(last + 1, 0);
      } else {
        end = d.length;
        if (start > 0) start -= 1; // swallow the preceding newline on the last line
      }
      if (start === end) return { op: [], cursor: start };
      return { op: [ot.del(start, d.text.slice(start, end))], cursor: start };
    }, opts);
  }

  async resync(path: string): Promise<Document> {
    const doc = await this.openDoc(path);
    await this.mutex(doc.id).runExclusive(() => this.joinDoc(doc));
    return doc;
  }

  // -- comments ---------------------------------------------------------
  /**
   * Attach a comment to the `[start, end)` span of a document. Sends a ShareJS comment op
   * (which marks the range without changing the text) and posts the first thread message via
   * the chat REST service. Returns the created {@link Comment}.
   */
  async addComment(path: string, start: number, end: number, message: string): Promise<Comment> {
    if (!message) throw new EditError("'message' must be a non-empty string");
    const doc = await this.openDoc(path);
    const [s, e] = validateRange(doc, start, end);
    if (s === e) throw new EditError("cannot comment on an empty range");
    const threadId = randomBytes(12).toString("hex");

    // Post the message *before* anchoring. Neither half is rollback-able (Overleaf exposes no
    // delete-thread route), so order by which orphan is harmless: a thread with no anchor is
    // invisible in the project, whereas an anchor with no message shows as an empty comment
    // stuck on the text forever.
    await this.rest.postThreadMessage(threadId, message);

    // A comment op is text-neutral, so it rides the normal submit path (version + confirmation)
    // and leaves the mirror unchanged; the closure re-slices the freshly-synced text on retry.
    let commented = "";
    let anchor = s;
    await this.submit(doc, (d) => {
      const [cs, ce] = validateRange(d, start, end);
      // Re-check on every attempt: a resync between attempts can shorten the document and
      // collapse the range, and a zero-length op would still be length 1 (so submit would
      // happily commit an anchor attached to nothing).
      if (cs === ce) throw new EditError("cannot comment on an empty range");
      commented = d.text.slice(cs, ce);
      anchor = cs;
      return { op: [ot.comment(cs, commented, threadId)], cursor: null };
    });

    // Report the offset actually sent (the closure may have re-run against resynced text).
    const [line, column] = doc.offsetToRowcol(anchor);
    return { threadId, text: commented, offset: anchor, line, column, resolved: false, messages: [{ content: message }] };
  }

  /** List the comments anchored in a document, each merged with its thread of messages. */
  async listComments(path: string): Promise<Comment[]> {
    const doc = await this.openDoc(path);
    // Go through joinDoc so a failed join raises instead of silently reading as "no comments",
    // and so the mirror the offsets are mapped against comes from this same join.
    const ranges = await this.mutex(doc.id).runExclusive(() => this.joinDoc(doc));
    const comments = ranges.comments ?? [];
    if (comments.length === 0) return [];
    // Deliberately not caught: a failed threads fetch would otherwise be indistinguishable
    // from every thread being empty and unresolved.
    const threads = await this.rest.getThreads();
    return comments.flatMap((cm) => {
      const threadId = cm.op?.t ?? cm.id;
      const offset = cm.op?.p;
      // A range we cannot interpret is skipped rather than reported at offset 0 with a blank
      // thread id, which would be indistinguishable from a real comment on the first character.
      if (!threadId || offset === undefined) return [];
      const [line, column] = doc.offsetToRowcol(offset);
      const thread = threads[threadId];
      const messages = (thread?.messages ?? []).map((m) => ({
        content: m.content ?? "", // REST JSON is real UTF-8, not the realtime byte-view
        author: m.user?.first_name,
        email: m.user?.email,
        timestamp: m.timestamp,
      }));
      return [{
        threadId,
        text: ot.decodeWireText(cm.op?.c ?? ""),
        offset,
        line,
        column,
        resolved: Boolean(thread?.resolved),
        messages,
      }];
    });
  }

  /**
   * Resolve comment threads of a document by thread id (from {@link listComments}), as the
   * review panel's Resolve does: the comment leaves the open list but keeps its messages and
   * can be reopened. Ids are checked against the document's anchored comments first; if any is
   * not anchored in this document, nothing is changed. Threads already resolved are left alone.
   * Returns the affected comments in their new state.
   */
  resolveComments(path: string, threadIds: string[]): Promise<Comment[]> {
    return this.setCommentsResolved(path, threadIds, true);
  }

  /** Reopen resolved comment threads of a document; the counterpart of {@link resolveComments}. */
  reopenComments(path: string, threadIds: string[]): Promise<Comment[]> {
    return this.setCommentsResolved(path, threadIds, false);
  }

  private async setCommentsResolved(path: string, threadIds: string[], resolved: boolean): Promise<Comment[]> {
    const wanted = [...new Set(threadIds)];
    if (wanted.length === 0) return [];
    const verb = resolved ? "resolved" : "reopened";
    const comments = new Map((await this.listComments(path)).map((c) => [c.threadId, c]));
    const missing = wanted.filter((id) => !comments.has(id));
    if (missing.length > 0) {
      throw new ClaudeleafError(
        `not ${verb}: ${missing.length} thread id(s) are not comments in ${path} ` +
          `(${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ", ..." : ""}); nothing was ${verb}`,
      );
    }
    const doc = await this.openDoc(path);
    const done: string[] = [];
    for (const id of wanted) {
      if (comments.get(id)!.resolved === resolved) continue; // already in that state
      try {
        await this.rest.setThreadResolved(doc.id, id, resolved);
      } catch (e) {
        // One request per thread, so a failure part-way leaves the earlier ones changed: say which.
        const prefix = done.length ? `${verb} ${done.join(", ")} before failing; ` : "";
        throw new ClaudeleafError(`${prefix}thread ${id} was not ${verb}: ${(e as Error).message}`);
      }
      done.push(id);
    }
    return wanted.map((id) => ({ ...comments.get(id)!, resolved }));
  }

  // -- tracked changes --------------------------------------------------
  /**
   * List a document's pending tracked changes (review-mode suggestions), in document order,
   * with their author where the author is a member of the project. Read-only.
   */
  async listTrackedChanges(path?: string): Promise<TrackedChange[]> {
    if (path === undefined) {
      // Every document in tree order, one join at a time.
      const all: TrackedChange[] = [];
      for (const e of this.entities.filter((x) => x.type === "doc")) all.push(...(await this.listTrackedChanges(e.path)));
      return all;
    }
    const doc = await this.openDoc(path);
    // Through joinDoc for the same reasons as listComments: a failed join raises, and the
    // offsets are mapped against the text of this same join.
    const ranges = await this.mutex(doc.id).runExclusive(() => this.joinDoc(doc));
    return parseChanges(ranges.changes)
      .sort((a, b) => a.offset - b.offset)
      .map((c) => this.describeChange(doc, c));
  }

  /**
   * Accept pending tracked changes of a document by id (from {@link listTrackedChanges}), as
   * the review panel's Accept does: an insertion becomes plain text, a deletion is final. The
   * text does not change. Ids are checked against freshly read ranges first; if any is not
   * pending in this document, nothing is accepted. Returns the accepted changes.
   */
  async acceptTrackedChanges(path: string, changeIds: string[]): Promise<TrackedChange[]> {
    const doc = await this.openDoc(path);
    const wanted = [...new Set(changeIds)];
    if (wanted.length === 0) return [];
    return this.mutex(doc.id).runExclusive(async () => {
      const ranges = await this.joinDoc(doc);
      const pending = new Map(parseChanges(ranges.changes).map((c) => [c.id, c]));
      const missing = wanted.filter((id) => !pending.has(id));
      if (missing.length > 0) {
        throw new ClaudeleafError(
          `not accepted: ${missing.length} change id(s) are not pending in ${doc.path} ` +
            `(${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ", ..." : ""}); nothing was accepted`,
        );
      }
      await this.rest.acceptChanges(doc.id, wanted);
      return wanted.map((id) => this.describeChange(doc, pending.get(id)!));
    });
  }

  private describeChange(doc: Document, c: ParsedChange): TrackedChange {
    const [line, column] = doc.offsetToRowcol(c.offset);
    const user = c.userId ? this.projectUser(c.userId) : undefined;
    const name = user ? [user.first_name, user.last_name].filter(Boolean).join(" ") : "";
    return {
      id: c.id,
      path: doc.path,
      kind: c.kind,
      text: c.text,
      offset: c.offset,
      line,
      column,
      userId: c.userId,
      author: name || undefined,
      email: user?.email as string | undefined,
      timestamp: c.timestamp,
    };
  }

  /** The signed-in user's id, or null if it cannot be determined (then nothing counts as own). */
  private async ownUserId(): Promise<string | null> {
    try {
      return await this.rest.currentUserId();
    } catch {
      return null;
    }
  }

  /** The owner or member with this user id, from the joinProject payload. */
  private projectUser(userId: string): Record<string, any> | undefined {
    const owner = this.project.owner as Record<string, any> | undefined;
    const people = [owner, ...((this.project.members as Record<string, any>[]) ?? [])];
    return people.find((u) => u && (u._id === userId || u.id === userId));
  }

  // -- presence & structure ---------------------------------------------
  async setCursor(path: string, line: number, column: number): Promise<void> {
    const doc = await this.openDoc(path);
    await this.rt.emit(
      "clientTracking.updatePosition",
      [{ row: line, column, doc_id: doc.id }],
      { wantAck: false },
    );
  }

  async getConnectedUsers(): Promise<ConnectedUser[]> {
    const result = await this.rt.emit("clientTracking.getConnectedUsers");
    const last = result[result.length - 1];
    return Array.isArray(last) ? (last as ConnectedUser[]) : [];
  }

  async createDocument(name: string, folder?: string): Promise<{ _id?: string }> {
    const folderId = this.folderId(folder);
    const result = await this.rest.createDoc(name, folderId);
    // The realtime `reciveNewDoc` event may land before or after this; register the doc once.
    if (result._id && !this.entities.some((e) => e.id === result._id)) {
      this.entities.push({
        id: result._id,
        name,
        path: joinPath(folder, name),
        type: "doc",
        folderId,
      });
    }
    return result;
  }

  /**
   * Upload a binary file (e.g. an image for `\includegraphics`) into the project.
   * `source` is a local file path or a Buffer (then `name` is required). An existing file
   * with the same name in the folder is replaced.
   */
  async uploadFile(
    source: string | Uint8Array,
    folder?: string,
    name?: string,
  ): Promise<{ _id?: string; path: string }> {
    const unsupported = (file: string) =>
      new ClaudeleafError(
        `unsupported file type for ${file} (allowed: ${Object.keys(UPLOAD_TYPES).join(", ")})`,
      );
    let data: Uint8Array;
    let fileName = name;
    if (typeof source === "string") {
      // Check the local file's own extension too, not just the uploaded name: otherwise `name`
      // could relabel any readable file (e.g. a private key) as an image and upload it.
      if (!UPLOAD_TYPES[extname(source).toLowerCase()]) throw unsupported(source);
      data = await readFile(source);
      fileName ??= basename(source);
    } else {
      if (!fileName) throw new ClaudeleafError("a name is required when uploading raw bytes");
      data = source;
    }
    if (/[\\/]/.test(fileName)) throw new ClaudeleafError(`invalid file name: ${fileName}`);
    const mime = UPLOAD_TYPES[extname(fileName).toLowerCase()];
    if (!mime) throw unsupported(fileName);
    if (data.byteLength === 0) throw new ClaudeleafError(`${fileName} is empty`);
    if (data.byteLength > MAX_UPLOAD_BYTES) {
      throw new ClaudeleafError(`${fileName} exceeds the ${MAX_UPLOAD_BYTES / 1024 / 1024} MB upload limit`);
    }
    const folderId = this.folderId(folder);
    const result = await this.rest.uploadFile(fileName, folderId, data, mime);
    const path = joinPath(folder, fileName);
    this.entities = this.entities.filter((e) => !(e.path === path && e.type === "file"));
    if (result._id) {
      this.entities.push({ id: result._id, name: fileName, path, type: "file", folderId });
    }
    return { ...result, path };
  }

  async createFolder(name: string, folder?: string): Promise<{ _id?: string }> {
    const parentId = this.folderId(folder);
    const result = await this.rest.createFolder(name, parentId);
    if (result._id) {
      this.insertFolderIntoTree(parentId, { _id: result._id, name }); // no-op if the realtime event won
    }
    return result;
  }

  async deleteDocument(path: string): Promise<void> {
    const entity = this.resolve(path);
    await this.rest.deleteEntity(entity.id, entity.type);
    this.docs.delete(entity.id);
    this.entities = this.entities.filter((e) => e.id !== entity.id);
  }

  async renameDocument(path: string, newName: string): Promise<void> {
    const entity = this.resolve(path);
    await this.rest.renameEntity(entity.id, entity.type, newName);
    const parent = entity.path.includes("/") ? entity.path.replace(/\/[^/]*$/, "") : "";
    entity.name = newName;
    entity.path = parent ? `${parent}/${newName}` : newName;
  }

  /**
   * Upload bytes as a file named `name` into `folder` (root if omitted). Overleaf stores text it
   * can edit as a document and anything else as a binary file. A same-named entry is replaced
   * by the server, so that only happens with `overwrite`.
   */
  async uploadFile(
    name: string,
    data: Uint8Array,
    folder?: string,
    overwrite = false,
    mimeType?: string,
  ): Promise<{ id: string; type: "doc" | "file"; path: string; replaced: boolean }> {
    if (!name || name.includes("/")) throw new EditError("name must be a plain file name; use `folder` for the location");
    if (data.length > MAX_UPLOAD_BYTES) throw new EditError(`file is ${data.length} bytes; Overleaf accepts at most ${MAX_UPLOAD_BYTES}`);
    const folderId = this.destFolderId(folder);
    const parent = this.folderPathById(folderId);
    const path = (parent ? parent + "/" : "") + name;
    if (this.allFolders().some((f) => f.parentId === folderId && f.node.name === name)) {
      throw new EditError(`${path} is a folder; pick another name`);
    }
    const existing = this.entities.find((e) => e.folderId === folderId && e.name === name);
    if (existing && !overwrite) throw new EditError(`${path} already exists; pass overwrite=true to replace it`);

    const res = await this.rest.upload(folderId, name, data, mimeType ?? mimeFor(name));
    if (!res.success || !res.entity_id) {
      throw new ClaudeleafError(`Overleaf rejected the upload of ${name}: ${JSON.stringify(res.error ?? res)}`);
    }
    const type = res.entity_type === "doc" ? "doc" : "file";
    if (existing) {
      this.docs.delete(existing.id); // contents changed server-side: re-join on the next read
      this.entities = this.entities.filter((e) => e.id !== existing.id);
    }
    if (!this.entities.some((e) => e.id === res.entity_id)) {
      this.entities.push({ id: res.entity_id, name, path, type, folderId });
    }
    return { id: res.entity_id, type, path, replaced: Boolean(existing) };
  }

  /** Bytes of a document (its text, UTF-8) or binary file. */
  async downloadFile(path: string): Promise<{ path: string; type: "doc" | "file"; data: Buffer }> {
    const entity = this.resolve(path);
    if (entity.type === "doc") {
      return { path: entity.path, type: "doc", data: Buffer.from(await this.readDocument(entity.path), "utf8") };
    }
    const data = await this.rest.fetchBuffer(`/project/${this.projectId}/file/${entity.id}`);
    return { path: entity.path, type: "file", data };
  }

  /** The whole project as a zip archive (as the editor's "Download source" produces). */
  async downloadProjectZip(): Promise<Buffer> {
    return this.rest.fetchBuffer(`/project/${this.projectId}/download/zip`);
  }

  // -- history ------------------------------------------------------------
  /**
   * The project's history, newest first, `limit` entries at a time (default 20, max 100). Overleaf
   * returns the whole list, so paging is done here: pass the previous `nextBefore` as `before`.
   * With `path`, only entries that touched that file.
   */
  async history(opts: { limit?: number; before?: number; path?: string } = {}): Promise<HistoryPage> {
    const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 20), 1), 100);
    const path = opts.path?.trim().replace(/^\/+/, "");
    const all = (await this.rest.historyUpdates(limit, opts.before)).map(toHistoryUpdate);
    const entries = path ? all.filter((u) => touches(u, path)) : all;
    const updates = entries.slice(0, limit);
    const more = entries.length > limit && updates[updates.length - 1].fromVersion > 0;
    return { updates, nextBefore: more ? updates[updates.length - 1].fromVersion : undefined };
  }

  /** The version number of the newest history entry. */
  async latestVersion(): Promise<number> {
    const [latest] = await this.rest.historyUpdates(1);
    if (!latest) throw new EditError("the project has no history yet");
    return latest.toV;
  }

  /** A document's text as it was at history `version` (text files only). */
  async fileAtVersion(path: string, version: number): Promise<string> {
    const raw = await this.rest.historyDiff(path, version, version);
    if (raw.some((c) => c.binary)) throw new EditError(`${path} is a binary file; use restoreFile to bring it back`);
    if (raw.length === 0) {
      // an empty file and a missing one both give an empty diff: tell them apart by the file tree
      const tree = await this.rest.historyFileTreeDiff(version, version);
      if (!tree.some((f) => f.pathname === path)) throw new DocumentNotFoundError(`${path} did not exist at version ${version}`);
    }
    return sideText(raw, "to");
  }

  /** What changed in one file between two versions (long unchanged stretches are shortened). */
  async diffFile(path: string, fromVersion: number, toVersion: number, context = 80) {
    const raw = await this.rest.historyDiff(path, fromVersion, toVersion);
    if (raw.some((c) => c.binary)) throw new EditError(`${path} is a binary file; it has no text diff`);
    const chunks = toChunks(raw, context);
    return {
      path,
      fromVersion,
      toVersion,
      identical: raw.every((c) => c.i === undefined && c.d === undefined),
      addedChars: raw.reduce((n, c) => n + (c.i?.length ?? 0), 0),
      removedChars: raw.reduce((n, c) => n + (c.d?.length ?? 0), 0),
      chunks,
    };
  }

  /** The files that differ between two versions (`includeUnchanged` also lists the rest). */
  async changedFiles(fromVersion: number, toVersion: number, includeUnchanged = false): Promise<FileChange[]> {
    const all = (await this.rest.historyFileTreeDiff(fromVersion, toVersion)).map(toFileChange);
    return includeUnchanged ? all : all.filter((f) => f.operation);
  }

  async listLabels(): Promise<HistoryLabel[]> {
    return (await this.rest.listLabels()).map(toLabel).sort((a, b) => b.version - a.version);
  }

  /** Label a history version (default: the latest) so it is easy to find or restore later. */
  async createLabel(comment: string, version?: number): Promise<HistoryLabel> {
    if (!comment.trim()) throw new EditError("a label needs a comment");
    const v = version ?? (await this.latestVersion());
    return toLabel(await this.rest.createLabel(comment.trim(), v));
  }

  /** Delete a label, by id or by its exact comment when that is unambiguous. */
  async deleteLabel(ref: string): Promise<HistoryLabel> {
    const labels = await this.listLabels();
    const byId = labels.find((l) => l.id === ref);
    const byComment = labels.filter((l) => l.comment === ref);
    const label = byId ?? (byComment.length === 1 ? byComment[0] : undefined);
    if (!label) {
      throw new EditError(
        byComment.length > 1
          ? `${byComment.length} labels are called ${JSON.stringify(ref)}; use the label id`
          : `no label matching ${JSON.stringify(ref)} (known: ${labels.map((l) => l.comment).join(", ") || "none"})`,
      );
    }
    await this.rest.deleteLabel(label.id);
    return label;
  }

  /**
   * Bring a file back as it was at `version`. A deleted file returns under its old name; a file
   * that still exists is restored as a new copy ("name (Restored on ...)") and left untouched.
   */
  async restoreFile(path: string, version: number): Promise<{ id?: string; type?: string; path?: string }> {
    const res = await this.rest.restoreFile(path.trim().replace(/^\/+/, ""), version);
    for (let i = 0; res.id && i < 15; i++) {
      const e = this.entities.find((x) => x.id === res.id);
      if (e) return { id: res.id, type: res.type, path: e.path };
      await sleep(200); // the tree event has not arrived yet
    }
    return { id: res.id, type: res.type };
  }

  /** Replace a document's current text with its text at `version` (an in-place revert). */
  async revertFile(path: string, version: number, expectedVersion?: number): Promise<Document> {
    const text = await this.fileAtVersion(path, version);
    return this.setText(path, text, expectedVersion);
  }

  /**
   * Put the whole project back as it was at `version`. Reversible: it is recorded as a new history
   * entry, and a label ("Before restoring to version N") marks the state it replaced.
   */
  async restoreProject(version: number): Promise<{ restored: { id: string; type: string; path: string }[]; safetyLabel: HistoryLabel }> {
    const safetyLabel = await this.createLabel(`Before restoring to version ${version}`);
    const restored = await this.rest.revertProject(version);
    return { restored, safetyLabel };
  }

  /**
   * Move a document, file or folder into `destFolder` (a folder path; omit or "/" for the
   * project root). Paths of everything inside a moved folder are updated.
   */
  async moveEntity(path: string, destFolder?: string): Promise<{ moved: string; to: string }> {
    const destId = this.destFolderId(destFolder);
    const destPath = this.folderPathById(destId);
    const entity = this.findEntity(path);
    if (entity) {
      if (entity.folderId === destId) return { moved: entity.path, to: destPath };
      this.assertFreeName(entity.name, destId, destPath);
      await this.rest.moveEntity(entity.id, entity.type, destId);
      this.applyEntityMove(entity.id, destId);
      return { moved: path, to: destPath };
    }
    const folder = this.resolveFolder(path);
    const folderId = folder.node._id as string;
    if (this.subtreeIds(folder.node).has(destId)) {
      throw new EditError(`cannot move folder ${folder.path} into itself or one of its subfolders`);
    }
    if (folder.parentId === destId) return { moved: folder.path, to: destPath };
    this.assertFreeName(folder.node.name as string, destId, destPath);
    await this.rest.moveEntity(folderId, "folder", destId);
    this.applyEntityMove(folderId, destId);
    return { moved: folder.path, to: destPath };
  }

  /**
   * Delete a folder. A non-empty folder is only deleted with `recursive` - the whole subtree
   * (subfolders, documents and files) goes with it.
   */
  async deleteFolder(
    path: string,
    recursive = false,
  ): Promise<{ deleted: string; documents: number; files: number; folders: number }> {
    const folder = this.resolveFolder(path);
    const ids = this.subtreeIds(folder.node);
    const inside = this.entities.filter((e) => e.folderId && ids.has(e.folderId));
    const counts = {
      deleted: folder.path,
      documents: inside.filter((e) => e.type === "doc").length,
      files: inside.filter((e) => e.type === "file").length,
      folders: ids.size - 1,
    };
    if (!recursive && (inside.length > 0 || counts.folders > 0)) {
      throw new EditError(
        `folder ${folder.path} is not empty (${counts.documents} documents, ${counts.files} files, ` +
          `${counts.folders} subfolders); pass recursive=true to delete it with everything inside`,
      );
    }
    await this.rest.deleteEntity(folder.node._id as string, "folder");
    this.applyFolderRemoval(folder.node._id as string);
    return counts;
  }

  /**
   * Change how the project compiles: the LaTeX engine, the main (root) document and/or the TeX
   * Live image. Returns the project info as it is afterwards.
   */
  async setCompileSettings(opts: {
    compiler?: string;
    rootDoc?: string;
    imageName?: string;
  }): Promise<ProjectInfo> {
    const payload: { compiler?: string; rootDocId?: string; imageName?: string } = {};
    if (opts.compiler !== undefined) {
      if (!(COMPILERS as readonly string[]).includes(opts.compiler)) {
        throw new EditError(`unknown compiler ${opts.compiler} (use one of: ${COMPILERS.join(", ")})`);
      }
      payload.compiler = opts.compiler;
    }
    if (opts.rootDoc !== undefined) {
      const entity = this.resolve(opts.rootDoc);
      if (entity.type !== "doc") throw new EditError(`${entity.path} is a file, not a document: it cannot be the main file`);
      payload.rootDocId = entity.id;
    }
    if (opts.imageName !== undefined) {
      if (!opts.imageName.trim()) throw new EditError("imageName must not be empty");
      payload.imageName = opts.imageName.trim();
    }
    if (Object.keys(payload).length === 0) {
      throw new EditError("nothing to change: pass compiler, rootDoc and/or imageName");
    }
    await this.rest.updateSettings(payload);
    if (payload.compiler) this.project.compiler = payload.compiler;
    if (payload.rootDocId) this.project.rootDoc_id = payload.rootDocId;
    if (payload.imageName) this.project.imageName = payload.imageName;
    return this.projectInfo();
  }

  /**
   * Compile, then fetch one build output (`output.pdf`, `output.log`, ...) as bytes. `data` is
   * undefined when the build produced no such file (e.g. a failed compile has no PDF).
   */
  async fetchBuildOutput(
    fileName = "output.pdf",
    opts: CompileOptions = {},
  ): Promise<{ result: CompileResult; data?: Buffer }> {
    const result = await this.compile(opts);
    const file = result.outputFiles.find((f) => f.path === fileName);
    if (!file) return { result };
    const rel = file.url.startsWith(this.config.baseUrl) ? file.url.slice(this.config.baseUrl.length) : file.url;
    return { result, data: await this.rest.fetchBuffer(rel) };
  }

  // -- compile ----------------------------------------------------------
  /**
   * Recompile the project's root document and return the status plus the parsed log.
   * `errors`/`warnings` come from parsing `output.log` - they can be non-empty even when
   * `success` is true, because LaTeX recovers and still produces a PDF.
   */
  async compile(opts: CompileOptions = {}): Promise<CompileResult> {
    let raw = await this.rest.compile(opts);
    // Overleaf rejects a compile that follows the previous one too closely with
    // "too-recently-compiled" (no output files, no log). Reporting that as a result would read
    // as "no errors" for a document that was never compiled, so wait and retry instead.
    for (let attempt = 0; raw.status === "too-recently-compiled" && attempt < 6; attempt++) {
      await sleep(this.compileRetryDelayMs);
      raw = await this.rest.compile(opts);
    }
    if (raw.status === "too-recently-compiled") {
      throw new ClaudeleafError("compile was rate-limited by Overleaf (too-recently-compiled); retry in a few seconds");
    }
    if (typeof raw.status !== "string") {
      // A 200 with a non-JSON body (e.g. a login page after a session-expiry redirect)
      // would otherwise look like a benign empty failure.
      throw new ClaudeleafError(
        "unexpected compile response (the session may have expired — run `claudeleaf login`)",
      );
    }
    const clsi = raw.clsiServerId ?? "";
    const withServer = (url: string): string =>
      `${this.config.baseUrl}${url}${url.includes("?") ? "&" : "?"}clsiserverid=${encodeURIComponent(clsi)}`;
    const outputFiles: OutputFile[] = (raw.outputFiles ?? []).map((f) => ({
      path: f.path,
      type: f.type ?? "",
      build: f.build ?? "",
      url: withServer(f.url),
    }));

    let log = "";
    const logFile = (raw.outputFiles ?? []).find((f) => f.path === "output.log");
    if (logFile) {
      try {
        log = await this.rest.fetchText(
          `${logFile.url}?clsiserverid=${encodeURIComponent(clsi)}`,
        );
      } catch {
        /* the log may be unavailable (e.g. nothing compiled); leave it empty */
      }
    }

    const entries = parseLatexLog(log);
    return {
      status: raw.status,
      success: raw.status === "success",
      errors: entries.filter((e) => e.level === "error"),
      warnings: entries.filter((e) => e.level === "warning"),
      badBoxes: entries.filter((e) => e.level === "typesetting"),
      log,
      outputFiles,
      pdfUrl: outputFiles.find((f) => f.path === "output.pdf")?.url,
    };
  }

  // -- internals: tree --------------------------------------------------
  private ingestProject(payload: Record<string, any>): void {
    const project = (payload.project as Record<string, any>) ?? payload;
    this.project = project;
    const entities: Entity[] = [];
    const root = (project.rootFolder as Record<string, any>[])?.[0];
    if (root) {
      this.rootFolderId = root._id as string;
      this.walkFolder(root, "", entities);
    }
    this.entities = entities;
  }

  private walkFolder(folder: Record<string, any>, prefix: string, out: Entity[]): void {
    for (const doc of (folder.docs as Record<string, any>[]) ?? []) {
      out.push({ id: doc._id, name: doc.name, path: prefix + doc.name, type: "doc", folderId: folder._id });
    }
    for (const ref of (folder.fileRefs as Record<string, any>[]) ?? []) {
      out.push({ id: ref._id, name: ref.name, path: prefix + ref.name, type: "file", folderId: folder._id });
    }
    for (const sub of (folder.folders as Record<string, any>[]) ?? []) {
      this.walkFolder(sub, prefix + sub.name + "/", out);
    }
  }

  private resolve(pathOrId: string): Entity {
    const ref = pathOrId.trim().replace(/^\/+/, "");
    for (const e of this.entities) if (e.path === ref || e.id === ref) return e;
    const matches = this.entities.filter((e) => e.name === ref);
    if (matches.length === 1) return matches[0];
    throw new DocumentNotFoundError(
      `no document or file matching ${pathOrId} ` +
        `(known: ${this.entities.map((e) => e.path).join(", ") || "none"})`,
    );
  }

  private folderId(folder?: string): string {
    if (!folder || folder === "/" || folder === "") {
      if (!this.rootFolderId) throw new ClaudeleafError("root folder id unknown");
      return this.rootFolderId;
    }
    const ref = folder.trim().replace(/^\/+/, "").replace(/\/+$/, "");
    const root = (this.project.rootFolder as Record<string, any>[])?.[0] ?? {};
    const found = this.findFolder(root, "", ref);
    if (!found) throw new DocumentNotFoundError(`no folder matching ${folder}`);
    return found;
  }

  private findFolder(folder: Record<string, any>, prefix: string, ref: string): string | null {
    for (const sub of (folder.folders as Record<string, any>[]) ?? []) {
      const path = prefix + sub.name;
      if (path === ref || sub.name === ref) return sub._id;
      const nested = this.findFolder(sub, path + "/", ref);
      if (nested) return nested;
    }
    return null;
  }

  private folderPathById(folderId: string): string {
    if (folderId === this.rootFolderId) return "";
    const root = (this.project.rootFolder as Record<string, any>[])?.[0] ?? {};
    const walk = (folder: Record<string, any>, prefix: string): string | null => {
      for (const sub of (folder.folders as Record<string, any>[]) ?? []) {
        const path = (prefix ? prefix + "/" : "") + sub.name;
        if (sub._id === folderId) return path;
        const found = walk(sub, path);
        if (found !== null) return found;
      }
      return null;
    };
    return walk(root, "") ?? "";
  }

  /** Every folder (root excluded) with its path and parent id, parents before children. */
  private allFolders(): { node: Record<string, any>; path: string; parentId: string }[] {
    const out: { node: Record<string, any>; path: string; parentId: string }[] = [];
    const root = (this.project.rootFolder as Record<string, any>[])?.[0];
    const walk = (folder: Record<string, any>, prefix: string): void => {
      for (const sub of (folder.folders as Record<string, any>[]) ?? []) {
        const path = prefix + sub.name;
        out.push({ node: sub, path, parentId: folder._id as string });
        walk(sub, path + "/");
      }
    };
    if (root) walk(root, "");
    return out;
  }

  /** Resolve a folder by exact path or id (a bare name only if it is unambiguous). */
  private resolveFolder(ref: string): { node: Record<string, any>; path: string; parentId: string } {
    const want = ref.trim().replace(/^\/+/, "").replace(/\/+$/, "");
    const all = this.allFolders();
    const exact = all.find((f) => f.path === want || f.node._id === want);
    if (exact) return exact;
    const byName = all.filter((f) => f.node.name === want);
    if (byName.length === 1) return byName[0];
    if (byName.length > 1) {
      throw new DocumentNotFoundError(
        `folder name ${ref} is ambiguous (${byName.map((f) => f.path).join(", ")}); use the full path`,
      );
    }
    throw new DocumentNotFoundError(
      `no folder matching ${ref} (known: ${all.map((f) => f.path).join(", ") || "none"})`,
    );
  }

  private destFolderId(dest?: string): string {
    if (!dest || dest.trim() === "" || dest.trim() === "/") {
      if (!this.rootFolderId) throw new ClaudeleafError("root folder id unknown");
      return this.rootFolderId;
    }
    return this.resolveFolder(dest).node._id as string;
  }

  /** An entity (doc/file) by exact path or id, or undefined - never a guess by bare name. */
  private findEntity(pathOrId: string): Entity | undefined {
    const ref = pathOrId.trim().replace(/^\/+/, "");
    return this.entities.find((e) => e.path === ref || e.id === ref);
  }

  private subtreeIds(node: Record<string, any>): Set<string> {
    const ids = new Set<string>([node._id as string]);
    for (const sub of (node.folders as Record<string, any>[]) ?? []) {
      for (const id of this.subtreeIds(sub)) ids.add(id);
    }
    return ids;
  }

  private assertFreeName(name: string, destId: string, destPath: string): void {
    const clash =
      this.entities.some((e) => e.folderId === destId && e.name === name) ||
      this.allFolders().some((f) => f.parentId === destId && f.node.name === name);
    if (clash) {
      throw new EditError(`${destPath ? destPath + "/" : ""}${name} already exists; rename it or pick another folder`);
    }
  }

  /** Recompute the path of every entity living in one of `folderIds` from the (updated) tree. */
  private repath(folderIds: Set<string>): void {
    for (const e of this.entities) {
      if (e.folderId && folderIds.has(e.folderId)) {
        const parent = this.folderPathById(e.folderId);
        e.path = (parent ? parent + "/" : "") + e.name;
      }
    }
  }

  /** Apply a move (REST result or realtime event) of a doc/file/folder; idempotent. */
  private applyEntityMove(entityId: string, destFolderId: string): void {
    const folder = this.allFolders().find((f) => f.node._id === entityId);
    if (folder) {
      if (folder.parentId === destFolderId) return;
      const root = (this.project.rootFolder as Record<string, any>[])?.[0];
      const detach = (f: Record<string, any>): boolean => {
        const list = (f.folders as Record<string, any>[]) ?? [];
        const i = list.findIndex((x) => x._id === entityId);
        if (i >= 0) {
          list.splice(i, 1);
          return true;
        }
        return list.some(detach);
      };
      if (!root || !detach(root)) return;
      const attach = (f: Record<string, any>): boolean => {
        if (f._id === destFolderId) {
          (f.folders ??= []).push(folder.node);
          return true;
        }
        return ((f.folders as Record<string, any>[]) ?? []).some(attach);
      };
      attach(root);
      this.repath(this.subtreeIds(folder.node));
      return;
    }
    const parentPath = this.folderPathById(destFolderId);
    for (const e of this.entities) {
      if (e.id === entityId) {
        e.folderId = destFolderId;
        e.path = (parentPath ? parentPath + "/" : "") + e.name;
      }
    }
  }

  /** Drop a folder and everything inside it from the local state; idempotent. */
  private applyFolderRemoval(folderId: string): boolean {
    const folder = this.allFolders().find((f) => f.node._id === folderId);
    if (!folder) return false;
    const ids = this.subtreeIds(folder.node);
    const root = (this.project.rootFolder as Record<string, any>[])?.[0];
    const detach = (f: Record<string, any>): boolean => {
      const list = (f.folders as Record<string, any>[]) ?? [];
      const i = list.findIndex((x) => x._id === folderId);
      if (i >= 0) {
        list.splice(i, 1);
        return true;
      }
      return list.some(detach);
    };
    if (root) detach(root);
    for (const e of this.entities) if (e.folderId && ids.has(e.folderId)) this.docs.delete(e.id);
    this.entities = this.entities.filter((e) => !(e.folderId && ids.has(e.folderId)));
    return true;
  }

  // -- internals: editing -----------------------------------------------
  private mutex(docId: string): Mutex {
    let m = this.mutexes.get(docId);
    if (!m) {
      m = new Mutex();
      this.mutexes.set(docId, m);
    }
    return m;
  }

  private async openDoc(path: string): Promise<Document> {
    const entity = this.resolve(path);
    if (entity.type !== "doc") {
      throw new EditError(`${entity.path} is a binary file, not an editable document`);
    }
    let doc = this.docs.get(entity.id);
    if (!doc) {
      return this.mutex(entity.id).runExclusive(async () => {
        let d = this.docs.get(entity.id);
        if (!d) {
          d = new Document(entity.id, entity.name, entity.path);
          this.docs.set(entity.id, d);
        }
        await this.ensureJoined(d);
        return d;
      });
    }
    if (!doc.loaded || doc.joinGeneration !== this.rt.generation) {
      const d = doc;
      await this.mutex(d.id).runExclusive(() => this.ensureJoined(d));
    }
    return doc;
  }

  private async ensureJoined(doc: Document): Promise<void> {
    if (!doc.loaded || doc.joinGeneration !== this.rt.generation) await this.joinDoc(doc);
  }

  /**
   * (Re)join a document, refresh its mirror, and return the ranges the server sent with it.
   * Every read of ranges goes through here so it inherits the error check and the backoff
   * that rides out a `joinLeaveEpoch mismatch`, and so the ranges and the mirror they are
   * interpreted against always come from the same join.
   */
  private async joinDoc(doc: Document, attempts = 5): Promise<DocRanges> {
    let lastError: Error | undefined;
    for (let i = 0; i < attempts; i++) {
      let result: unknown[];
      try {
        result = await this.rt.emit("joinDoc", [doc.id, { encodeRanges: true }], {
          timeout: this.config.requestTimeout,
        });
      } catch (e) {
        lastError = e as Error;
        await sleep(500 * (i + 1));
        continue;
      }
      // result = [error, lines, version, ...]
      if (!result || result[0] !== null) {
        lastError = new ClaudeleafError(
          `joinDoc failed for ${doc.path}: ${JSON.stringify(result?.[0] ?? "no response")}`,
        );
        await sleep(500 * (i + 1)); // ride out a transient joinLeaveEpoch mismatch
        continue;
      }
      const lines = (result[1] as string[]).map(ot.decodeWireText);
      doc.loadFromLines(lines, result[2] as number);
      doc.joinGeneration = this.rt.generation;
      // Ranges ride along in the join ack; its exact slot has moved between server versions,
      // so identify it by shape rather than index.
      return (
        result.find(
          (x): x is DocRanges =>
            !!x && typeof x === "object" && !Array.isArray(x) && ("comments" in x || "changes" in x),
        ) ?? {}
      );
    }
    throw lastError ?? new ClaudeleafError(`joinDoc failed for ${doc.path}`);
  }

  /**
   * Apply an edit. With `opts.expectedVersion` the edit is optimistic-locked: it is refused
   * (nothing is sent) unless the document is still at that version, i.e. nobody - collaborator or
   * this session - changed it since the caller read it. The check runs on every attempt, after the
   * doc is (re)joined, so an edit retried across a reconnect cannot slip past a remote change.
   */
  private submit(doc: Document, build: OpBuilder, opts: EditOptions = {}): Promise<Document> {
    return this.mutex(doc.id).runExclusive(async () => {
      let lastError: Error | undefined;
      for (let attempt = 0; attempt < 4; attempt++) {
        // Unless overwriting suggestions is allowed, re-join to get the current ranges: the
        // local mirror tracks text, not ranges, so ranges from an earlier join may be stale.
        let ranges: DocRanges | undefined;
        if (opts.overwriteTrackedChanges) await this.ensureJoined(doc);
        else ranges = await this.joinDoc(doc);
        if (opts.expectedVersion !== undefined && doc.version !== opts.expectedVersion) {
          throw new EditConflictError(
            `${doc.path} is at version ${doc.version}, not the expected ${opts.expectedVersion}: it changed ` +
              "since you read it. Re-read it (overleaf_read_document / overleaf_read_lines) and redo the edit.",
          );
        }
        const { op, cursor } = build(doc);
        if (op.length === 0) return doc;
        if (ranges) {
          let touched = findConflicts(op, parseChanges(ranges.changes));
          // Only a co-author's suggestion is protected; one's own stays editable. The user id
          // is looked up only when something is touched (an unknown id protects everything).
          if (touched.length > 0) touched = foreignChanges(touched, await this.ownUserId());
          if (touched.length > 0) {
            const described = touched.map((c) => this.describeChange(doc, c));
            throw new TrackedChangeConflictError(conflictMessage(doc.path, described), described);
          }
        }

        let newText: string;
        try {
          newText = ot.applyOp(doc.text, op);
        } catch (e) {
          lastError = e as Error;
          await this.joinDoc(doc); // mirror diverged; resync and rebuild
          continue;
        }

        const version = doc.version;
        // In track-changes mode, tag the update with a fresh id seed. The server records the
        // op's components as tracked changes (id = seed + a per-component counter) attributed
        // to the signed-in user, instead of applying it as a plain edit. The op wire format
        // and the resulting snapshot are unchanged, so the local mirror and confirmation
        // logic below stay correct.
        const update: Record<string, unknown> = { doc: doc.id, op, v: version };
        if (opts.trackChanges) update.meta = { tc: randomBytes(9).toString("hex") };
        const pending: PendingEdit = { deferred: new Deferred(), baseVersion: version };
        this.pending.set(doc.id, pending);
        try {
          await this.rt.emit(
            "applyOtUpdate",
            [doc.id, update],
            { timeout: this.config.requestTimeout, retryOnDrop: false },
          );
        } catch (e) {
          this.pending.delete(doc.id);
          if (e instanceof NotTransmittedError) {
            lastError = e; // never sent; reconnect, re-join, rebuild, retry
            await this.rt.waitUntilConnected().catch(() => undefined);
            continue;
          }
          await this.joinDoc(doc); // ambiguous; resync and surface
          throw new EditConflictError(
            `connection dropped while editing ${doc.path}; the document was resynced - ` +
              "please retry the edit",
          );
        }

        // The ack only means "received". Wait for the op-less otUpdateApplied that proves
        // the server actually applied our op (drop-aware).
        const result = await this.awaitConfirmation(pending.deferred);
        this.pending.delete(doc.id);
        if (result.status !== "confirmed") {
          await this.joinDoc(doc);
          throw new EditConflictError(
            `edit to ${doc.path} could not be confirmed (it may or may not have applied); ` +
              "the document was resynced - please re-check and retry",
          );
        }
        const confirmedVersion = result.version;
        if (confirmedVersion !== undefined && confirmedVersion !== version) {
          // A concurrent remote op landed before ours, so the local text is stale even
          // though our edit applied. Resync to the authoritative state.
          await this.joinDoc(doc);
          return doc;
        }
        doc.text = newText;
        doc.version = confirmedVersion !== undefined ? confirmedVersion + 1 : version + 1;
        void this.notifyCursor(doc, cursor);
        return doc;
      }
      throw new EditConflictError(
        `could not apply edit to ${doc.path} after retries: ${lastError}`,
      );
    });
  }

  private async awaitConfirmation(deferred: Deferred<number | undefined>): Promise<ConfirmResult> {
    const generation = this.rt.generation;
    const deadline = Date.now() + this.config.requestTimeout * 1000;
    for (;;) {
      if (deferred.settled) return { status: "confirmed", version: await deferred.promise };
      if (this.rt.generation !== generation || !this.rt.isConnected) return { status: "dropped" };
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { status: "timeout" };
      await Promise.race([
        deferred.promise.then(
          () => undefined,
          () => undefined,
        ),
        sleep(Math.min(remaining, 250)),
      ]);
    }
  }

  private async notifyCursor(doc: Document, offset: number | null): Promise<void> {
    if (offset === null) return;
    const [row, column] = doc.offsetToRowcol(offset);
    try {
      await this.rt.emit(
        "clientTracking.updatePosition",
        [{ row, column, doc_id: doc.id }],
        { wantAck: false },
      );
    } catch {
      /* presence is best-effort */
    }
  }

  // -- internals: incoming events ---------------------------------------
  private onEvent(name: string, args: unknown[]): void {
    if (name === "otUpdateApplied") {
      const data = args[0] as Record<string, any> | undefined;
      if (!data || typeof data !== "object") return;
      if (data.op === undefined) {
        this.resolveConfirmation(data.doc as string | undefined, data.v as number | undefined);
        return;
      }
      const doc = this.docs.get(data.doc as string);
      if (doc) void this.mutex(doc.id).runExclusive(() => this.applyRemoteOp(doc, data));
      return;
    }
    if (name === "otUpdateError") {
      const data = args[0] as Record<string, any> | undefined;
      const docId = data?.doc_id as string | undefined;
      const doc = docId ? this.docs.get(docId) : undefined;
      if (doc) void this.mutex(doc.id).runExclusive(() => this.joinDoc(doc));
      return;
    }
    if (TREE_EVENTS.has(name)) this.applyTreeEvent(name, args);
    else if (name in SETTING_EVENTS && typeof args[0] === "string") this.project[SETTING_EVENTS[name]] = args[0];
  }

  private resolveConfirmation(docId: string | undefined, version: number | undefined): void {
    if (!docId) return;
    const pending = this.pending.get(docId);
    if (!pending) return;
    if (version !== undefined && version < pending.baseVersion) return; // stale prior edit
    pending.deferred.resolve(version);
  }

  private async applyRemoteOp(doc: Document, data: Record<string, any>): Promise<void> {
    const version = data.v as number | undefined;
    const op = (data.op as ot.Op) ?? [];
    if (version === undefined) return;
    if (version < doc.version) return; // already applied (or our own echo)
    if (version > doc.version) {
      await this.joinDoc(doc); // version gap -> resync
      return;
    }
    try {
      doc.applyOp(ot.decodeWireOp(op));
      doc.version = version + 1;
    } catch {
      await this.joinDoc(doc); // did not apply cleanly -> resync
    }
  }

  private applyTreeEvent(name: string, args: unknown[]): void {
    try {
      if (name === "reciveNewDoc" || name === "reciveNewFile") {
        const parentId = args[0] as string;
        const entity = args[1] as Record<string, any>;
        const type = name === "reciveNewDoc" ? "doc" : "file";
        const parentPath = this.folderPathById(parentId);
        if (this.entities.some((e) => e.id === entity._id)) return; // already registered by our own REST call
        this.entities.push({
          id: entity._id,
          name: entity.name,
          path: (parentPath ? parentPath + "/" : "") + entity.name,
          type,
          folderId: parentId,
        });
      } else if (name === "reciveNewFolder") {
        this.insertFolderIntoTree(args[0] as string, args[1] as Record<string, any>);
      } else if (name === "removeEntity") {
        const entityId = args[0] as string;
        // A removed folder arrives as ONE event for the whole subtree.
        if (!this.applyFolderRemoval(entityId)) {
          this.entities = this.entities.filter((e) => e.id !== entityId);
          this.docs.delete(entityId);
        }
      } else if (name === "reciveEntityRename") {
        const entityId = args[0] as string;
        const newName = args[1] as string;
        const renamed = this.allFolders().find((f) => f.node._id === entityId);
        if (renamed) {
          renamed.node.name = newName;
          this.repath(this.subtreeIds(renamed.node));
          return;
        }
        for (const e of this.entities) {
          if (e.id === entityId) {
            const parent = e.path.includes("/") ? e.path.replace(/\/[^/]*$/, "") : "";
            e.name = newName;
            e.path = parent ? `${parent}/${newName}` : newName;
          }
        }
      } else if (name === "reciveEntityMove") {
        this.applyEntityMove(args[0] as string, args[1] as string);
      }
    } catch {
      /* unknown shape - ignore; existing docs keep working */
    }
  }

  private insertFolderIntoTree(parentId: string, folder: Record<string, any>): void {
    const node = { ...folder, folders: folder.folders ?? [], docs: folder.docs ?? [], fileRefs: folder.fileRefs ?? [] };
    const root = (this.project.rootFolder as Record<string, any>[])?.[0];
    if (!root) return;
    const walk = (f: Record<string, any>): boolean => {
      if (f._id === parentId) {
        if (!((f.folders ??= []) as Record<string, any>[]).some((x) => x._id === folder._id)) f.folders.push(node);
        return true;
      }
      return ((f.folders as Record<string, any>[]) ?? []).some(walk);
    };
    walk(root);
  }

  private async onReconnect(): Promise<void> {
    for (const doc of [...this.docs.values()]) {
      try {
        await this.mutex(doc.id).runExclusive(() => this.joinDoc(doc));
      } catch {
        /* will re-join lazily on next access */
      }
    }
  }
}

function conflictMessage(path: string, changes: TrackedChange[]): string {
  const shown = changes.slice(0, 3).map((c) => {
    const who = c.author ?? c.email ?? c.userId ?? "unknown author";
    const text = c.text.length > 60 ? c.text.slice(0, 57) + "..." : c.text;
    return `${c.kind === "insert" ? "insertion" : "deletion"} by ${who} at ${c.line}:${c.column} ${JSON.stringify(text)}`;
  });
  const more = changes.length > 3 ? ` and ${changes.length - 3} more` : "";
  return (
    `edit to ${path} not sent: it would touch ${changes.length} pending tracked change(s) by another author - ` +
    `${shown.join("; ")}${more}. Ask the author to accept or reject the suggestion first ` +
    "(or, only if the user explicitly said to override it, retry with overwriteTrackedChanges)."
  );
}

function clamp(value: number, length: number): number {
  return Math.max(0, Math.min(value, length));
}

function validateRange(doc: Document, start: number, end: number): [number, number] {
  let s = clamp(start, doc.length);
  let e = clamp(end, doc.length);
  if (s > e) [s, e] = [e, s];
  return [s, e];
}

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const UPLOAD_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".eps": "application/postscript",
};

function joinPath(folder: string | undefined, name: string): string {
  if (!folder || folder === "/" || folder === "") return name;
  return folder.trim().replace(/^\/+|\/+$/g, "") + "/" + name;
}
