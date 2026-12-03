/**
 * Claudeleaf - bring Claude (and any agent) into Overleaf.
 *
 *     import { OverleafClient } from "claudeleaf";
 *     const client = new OverleafClient();          // uses the cached session
 *     for (const p of await client.listProjects()) console.log(p.id, p.name);
 *     await client.append("My Paper", "main.tex", "% added by an agent\n");
 *
 * Run `claudeleaf login` once to sign in (a browser opens for manual login).
 */

export { OverleafClient } from "./client.js";
export { ProjectSession, type EditOptions } from "./session.js";
export { Config, parseProjectId } from "./config.js";
export { Document } from "./document.js";
export { parseLatexLog, splitByLevel } from "./logParser.js";
export {
  ClaudeleafError,
  ConfigError,
  AuthError,
  ConnectionError,
  NotTransmittedError,
  ProtocolError,
  TimeoutError,
  ProjectNotFoundError,
  DocumentNotFoundError,
  EditError,
  EditConflictError,
  TrackedChangeConflictError,
} from "./errors.js";
export type { OutlineEntry } from "./outline.js";
export type { MatchOptions } from "./searchText.js";
export type {
  Cookies,
  Entity,
  FolderInfo,
  TagInfo,
  Compiler,
  HistoryLabel,
  HistoryUpdate,
  HistoryPage,
  DiffChunk,
  FileChange,
  SearchMatch,
  FileMatches,
  ProjectSearchOptions,
  ProjectSearchResult,
  ProjectSummary,
  ProjectInfo,
  ConnectedUser,
  Comment,
  CommentMessage,
  TrackedChange,
  OutputFile,
  LogLevel,
  LogEntry,
  CompileOptions,
  CompileResult,
} from "./types.js";

export { version } from "./version.js";
export { COMPILERS } from "./types.js";
