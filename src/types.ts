/** Shared types for the public API. */

export type Cookies = Record<string, string>;

export interface Entity {
  id: string;
  name: string;
  path: string;
  type: "doc" | "file";
  folderId?: string;
}

/** A folder of a project; the root folder is not listed (its path is ""). */
export interface FolderInfo {
  id: string;
  name: string;
  /** Full path from the project root, e.g. `figures/plots`. */
  path: string;
}

export interface SearchMatch {
  /** 0-based line and column of the match start (like the edit tools). */
  line: number;
  column: number;
  length: number;
  /** The matching line (shortened around the match when very long). */
  text: string;
  /** Lines before / after, when `context` was requested. */
  before?: string[];
  after?: string[];
}

export interface FileMatches {
  path: string;
  matches: SearchMatch[];
}

export interface ProjectSearchOptions {
  regex?: boolean;
  caseSensitive?: boolean;
  /** Restrict to paths matching a glob (`*.tex`, `chapters/**`). */
  glob?: string;
  /** Lines of context around each match (0-5, default 0). */
  context?: number;
  /** Stop after this many matches overall (1-1000, default 100). */
  maxMatches?: number;
}

export interface ProjectSearchResult {
  query: string;
  files: FileMatches[];
  totalMatches: number;
  /** Documents that were read and searched. */
  filesSearched: number;
  /** True if `maxMatches` cut the results short. */
  truncated: boolean;
  /** Documents that could not be read. */
  errors: { path: string; error: string }[];
}

/** A project tag (a label users file projects under in the dashboard). */
export interface TagInfo {
  id: string;
  name: string;
  /** Hex colour such as `#ff0000`, when set. */
  color?: string;
  projectCount: number;
  projectIds: string[];
}

/** A named point in a project's history. `version` is a history version number. */
export interface HistoryLabel {
  id: string;
  comment: string;
  version: number;
  user?: string;
  createdAt?: string;
}

/** One entry of a project's history: the changes between two history versions. */
export interface HistoryUpdate {
  fromVersion: number;
  toVersion: number;
  /** ISO timestamps of the first and last change in the entry. */
  start: string;
  end: string;
  users: string[];
  /** What produced it, e.g. `upload`, `project-restore`; absent for ordinary editing. */
  origin?: string;
  /** Documents edited in this entry. */
  edited: string[];
  added: string[];
  removed: string[];
  renamed: { from: string; to: string }[];
  labels: HistoryLabel[];
}

export interface HistoryPage {
  updates: HistoryUpdate[];
  /** Pass as `before` to get the next (older) page; absent on the last page. */
  nextBefore?: number;
}

export interface DiffChunk {
  type: "unchanged" | "added" | "removed";
  text: string;
  /** Who made the change (added/removed chunks). */
  users?: string[];
}

export interface FileChange {
  path: string;
  /** `edited`, `added`, `removed` or `renamed`; absent when the file is unchanged. */
  operation?: string;
  /** New path, for a rename. */
  newPath?: string;
}

export interface ProjectSummary {
  id: string;
  name: string;
  /** Names of the tags the project is filed under (only set by listProjectsWithTags). */
  tags?: string[];
  accessLevel?: string;
  lastUpdated?: string;
  owner?: string;
  archived: boolean;
  trashed: boolean;
}

/** LaTeX engines Overleaf accepts for a project's compiler setting. */
export const COMPILERS = ["pdflatex", "latex", "xelatex", "lualatex"] as const;
export type Compiler = (typeof COMPILERS)[number];

export interface ProjectInfo {
  id: string;
  name: string;
  rootDocId?: string;
  /** Path of the main (root) document, when it is a known document of the project. */
  rootDoc?: string;
  compiler?: string;
  /** TeX Live image, e.g. `texlive-full:2026.1`. */
  imageName?: string;
  owner?: string;
  members: (string | undefined)[];
  publicAccessLevel?: string;
}

export interface ConnectedUser {
  user_id?: string;
  first_name?: string;
  last_name?: string;
  email?: string;
  cursorData?: { row: number; column: number; doc_id: string };
  [key: string]: unknown;
}

/** One message in a comment thread. */
export interface CommentMessage {
  content: string;
  /** Display name of the author, if known. */
  author?: string;
  email?: string;
  /** Epoch milliseconds when the message was posted. */
  timestamp?: number;
}

/** A comment anchored to a span of a document, with its thread of messages. */
export interface Comment {
  /** The comment thread id (Overleaf's `t`). */
  threadId: string;
  /** The commented-on text span. */
  text: string;
  /** Character offset of the span's start in the `\n`-joined document. */
  offset: number;
  /** 0-based line of the span's start. */
  line: number;
  /** 0-based column of the span's start. */
  column: number;
  /** Whether the thread has been resolved in Overleaf. */
  resolved: boolean;
  /** The thread's messages, oldest first. */
  messages: CommentMessage[];
}

/**
 * A pending tracked change (a review-mode suggestion) in a document. An `insert` is text that
 * is in the document at `[offset, offset + text.length)`; a `delete` is text that has been
 * removed from the document but is kept as a suggestion anchored at `offset` (shown struck
 * through until someone accepts or rejects it).
 */
export interface TrackedChange {
  /** Overleaf's change id. */
  id: string;
  /** Path of the document the change is in. */
  path: string;
  kind: "insert" | "delete";
  /** The suggested inserted text, or the text suggested for deletion. */
  text: string;
  /** Character offset in the `\n`-joined document. */
  offset: number;
  /** 0-based line of `offset`. */
  line: number;
  /** 0-based column of `offset`. */
  column: number;
  /** Overleaf user id of the author. */
  userId?: string;
  /** Author's name, if the user is a member of the project. */
  author?: string;
  email?: string;
  /** ISO timestamp of the change. */
  timestamp?: string;
}

/** A file produced by a compile (log, pdf, aux, ...). `url` is absolute and fetchable. */
export interface OutputFile {
  path: string;
  type: string;
  build: string;
  url: string;
}

export type LogLevel = "error" | "warning" | "typesetting";

/** One parsed entry from the LaTeX compile log. */
export interface LogEntry {
  level: LogLevel;
  message: string;
  file?: string;
  /**
   * 1-based LaTeX source line (as shown in the log and the Overleaf editor). NOTE: this is
   * 1-based, unlike the 0-based `line` of the edit/navigation methods — subtract 1 before
   * passing it to `insert`/`deleteLines`/etc.
   */
  line?: number;
  raw: string;
}

/** Options for a compile request. */
export interface CompileOptions {
  /** Draft mode — faster, skips some output (default false). */
  draft?: boolean;
  /** Abort at the first error instead of trying to recover (default false). */
  stopOnFirstError?: boolean;
}

/** The result of a compile: Overleaf's status plus the parsed log. */
export interface CompileResult {
  /** Raw Overleaf status: "success" | "failure" | "timedout" | "error" | ... */
  status: string;
  /** Whether Overleaf reported a successful compile (a PDF may still have LaTeX errors). */
  success: boolean;
  /** Parsed LaTeX errors (present even on a "success" status — LaTeX recovers). */
  errors: LogEntry[];
  /** Parsed LaTeX warnings. */
  warnings: LogEntry[];
  /** Typesetting problems (Overfull/Underfull boxes), with file and 1-based line when known. */
  badBoxes: LogEntry[];
  /** The raw `output.log` text (empty if it could not be fetched). */
  log: string;
  /** All output files (the PDF, logs, aux, ...). */
  outputFiles: OutputFile[];
  /** Convenience: the produced PDF's URL, if any. */
  pdfUrl?: string;
}
