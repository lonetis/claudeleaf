/**
 * Account-scoped Overleaf SDK.
 *
 * {@link OverleafClient} is tied to an account, not a single project: it lists every
 * project the account can access and edits any of them through one instance. Each project
 * is backed by a lazily-created, cached {@link ProjectSession}.
 *
 *     const client = new OverleafClient();
 *     for (const p of await client.listProjects()) console.log(p.id, p.name);
 *     await client.append("My Paper", "main.tex", "\\section{New}\n");
 *
 * Run `claudeleaf login` once to sign in; the session is cached and reused.
 */

import { SessionManager } from "./auth.js";
import { Config, parseProjectId } from "./config.js";
import type { Document } from "./document.js";
import { AuthError, ClaudeleafError, ProjectNotFoundError } from "./errors.js";
import { AccountRestClient, type RawTag } from "./rest.js";
import { ProjectSession, type EditOptions } from "./session.js";
import type { MatchOptions } from "./searchText.js";
import type {
  Comment,
  CompileOptions,
  CompileResult,
  ConnectedUser,
  Cookies,
  Entity,
  FolderInfo,
  ProjectSearchOptions,
  ProjectSearchResult,
  ProjectInfo,
  ProjectSummary,
  TagInfo,
  TrackedChange,
} from "./types.js";
import { Mutex } from "./util.js";

function toTagInfo(t: RawTag): TagInfo {
  return { id: t._id, name: t.name, color: t.color, projectCount: t.project_ids?.length ?? 0, projectIds: t.project_ids ?? [] };
}

/** A tag by id or name (exact, then case-insensitive); lists the available ones when none matches. */
function resolveTag(tags: TagInfo[], ref: string): TagInfo {
  const r = ref.trim();
  const found =
    tags.find((t) => t.id === r) ??
    tags.find((t) => t.name === r) ??
    tags.filter((t) => t.name.toLowerCase() === r.toLowerCase())[0];
  if (!found) {
    throw new ClaudeleafError(`no tag matching ${JSON.stringify(ref)} (available: ${tags.map((t) => t.name).join(", ") || "none"})`);
  }
  return found;
}

function assertName(name: string, what: string): void {
  if (!name.trim()) throw new ClaudeleafError(`${what} must not be empty`);
  if (name.trim().length > 150) throw new ClaudeleafError(`${what} is too long (max 150 characters)`);
}

export class OverleafClient {
  private readonly config: Config;
  private readonly sessions: SessionManager;
  private readonly projects = new Map<string, ProjectSession>();
  private readonly connecting = new Map<string, Promise<ProjectSession>>();
  private readonly resolveGuard = new Mutex();
  private readonly account: AccountRestClient;
  private projectList: ProjectSummary[] | null = null;

  constructor(config?: Config) {
    this.config = config ?? Config.fromEnv();
    this.sessions = new SessionManager(this.config);
    this.account = new AccountRestClient(this.config, this.sessions);
  }

  // -- account ----------------------------------------------------------
  /** Sign in interactively via a browser and cache the session. */
  login(): Promise<Cookies> {
    return this.sessions.login();
  }

  async isLoggedIn(): Promise<boolean> {
    try {
      await this.sessions.ensureValid(true);
      return true;
    } catch (e) {
      if (e instanceof AuthError) return false;
      throw e; // Overleaf unreachable / rate limiting: not the same as "not signed in"
    }
  }

  /** List every accessible project (cached; pass `refresh=false` to reuse the cache). */
  async listProjects(refresh = true): Promise<ProjectSummary[]> {
    if (refresh || this.projectList === null) {
      this.projectList = await this.account.listProjects();
    }
    return this.projectList;
  }

  // -- projects & tags (account-level) ---------------------------------
  /** Every tag of the account, with the projects filed under it. */
  async listTags(): Promise<TagInfo[]> {
    return (await this.account.listTags()).map(toTagInfo);
  }

  /** Projects with the names of their tags, optionally only those under `tag` (name or id). */
  async listProjectsWithTags(tag?: string): Promise<ProjectSummary[]> {
    const [projects, tags] = await Promise.all([this.listProjects(true), this.listTags()]);
    const wanted = tag === undefined ? undefined : resolveTag(tags, tag);
    return projects
      .filter((p) => !wanted || wanted.projectIds.includes(p.id))
      .map((p) => ({ ...p, tags: tags.filter((t) => t.projectIds.includes(p.id)).map((t) => t.name) }));
  }

  async createTag(name: string, color?: string): Promise<TagInfo> {
    assertName(name, "tag name");
    if (color !== undefined && !/^#[0-9a-fA-F]{6}$/.test(color)) {
      throw new ClaudeleafError(`color must be a hex value like #1a2b3c (got ${color})`);
    }
    return toTagInfo(await this.account.createTag(name.trim(), color));
  }

  async renameTag(tag: string, newName: string): Promise<TagInfo> {
    assertName(newName, "tag name");
    const t = resolveTag(await this.listTags(), tag);
    await this.account.renameTag(t.id, newName.trim());
    return { ...t, name: newName.trim() };
  }

  /** Delete a tag. Only the label goes away: the projects filed under it are untouched. */
  async deleteTag(tag: string): Promise<TagInfo> {
    const t = resolveTag(await this.listTags(), tag);
    await this.account.deleteTag(t.id);
    return t;
  }

  /** File a project under a tag, or take it out of it with `remove`. */
  async tagProject(project: string, tag: string, remove = false): Promise<{ project: string; tag: string; tagged: boolean }> {
    const [id] = await this.resolveGuard.runExclusive(() => this.resolveProject(project));
    const t = resolveTag(await this.listTags(), tag);
    if (remove) await this.account.untagProject(t.id, id);
    else await this.account.tagProject(t.id, id);
    return { project: id, tag: t.name, tagged: !remove };
  }

  async createProject(name: string, template: "none" | "example" = "none"): Promise<{ id: string; name: string }> {
    assertName(name, "project name");
    const res = await this.account.createProject(name.trim(), template);
    if (!res.project_id) throw new ClaudeleafError("Overleaf did not return the new project's id");
    this.projectList = null;
    return { id: res.project_id, name: name.trim() };
  }

  /** Copy a project (its files and settings); `tags` are tag names/ids to file the copy under. */
  async copyProject(project: string, newName: string, tags: string[] = []): Promise<{ id: string; name: string }> {
    assertName(newName, "project name");
    const [id] = await this.resolveGuard.runExclusive(() => this.resolveProject(project));
    const all = tags.length ? await this.listTags() : [];
    const res = await this.account.cloneProject(id, newName.trim(), tags.map((t) => resolveTag(all, t).id));
    if (!res.project_id) throw new ClaudeleafError("Overleaf did not return the copy's id");
    this.projectList = null;
    return { id: res.project_id, name: newName.trim() };
  }

  async renameProject(project: string, newName: string): Promise<{ id: string; name: string }> {
    assertName(newName, "project name");
    const [id] = await this.resolveGuard.runExclusive(() => this.resolveProject(project));
    await this.account.renameProject(id, newName.trim());
    this.projectList = null;
    return { id, name: newName.trim() };
  }

  /** Archive a project (hide it from the dashboard) or, with `archived=false`, bring it back. */
  async setArchived(project: string, archived = true): Promise<{ id: string; archived: boolean }> {
    const [id] = await this.resolveGuard.runExclusive(() => this.resolveProject(project));
    if (archived) await this.account.archiveProject(id);
    else await this.account.unarchiveProject(id);
    this.projectList = null;
    return { id, archived };
  }

  /** Move a project to the trash (recoverable) or, with `trashed=false`, restore it. */
  async setTrashed(project: string, trashed = true): Promise<{ id: string; trashed: boolean }> {
    const [id] = await this.resolveGuard.runExclusive(() => this.resolveProject(project));
    if (trashed) await this.account.trashProject(id);
    else await this.account.untrashProject(id);
    this.projectList = null;
    return { id, trashed };
  }

  /**
   * Permanently delete a project (irreversible). Safeguards: `confirmName` must equal the project's
   * exact name, and only the owner may delete (a collaborator would just be leaving the project).
   */
  async deleteProject(project: string, confirmName: string): Promise<{ id: string; name: string }> {
    const [id] = await this.resolveGuard.runExclusive(() => this.resolveProject(project));
    const summary = (await this.listProjects(true)).find((p) => p.id === id);
    if (!summary) throw new ProjectNotFoundError(`project ${project} not found in this account`);
    if (confirmName !== summary.name) {
      throw new ClaudeleafError(
        `refusing to delete: confirmName must be exactly the project's name (${JSON.stringify(summary.name)})`,
      );
    }
    if (summary.accessLevel !== "owner") {
      throw new ClaudeleafError(`only the owner can delete ${JSON.stringify(summary.name)} (your access: ${summary.accessLevel})`);
    }
    this.projects.get(id)?.close();
    this.projects.delete(id);
    await this.account.deleteProject(id);
    this.projectList = null;
    return { id, name: summary.name };
  }

  // -- project access ---------------------------------------------------
  /** Return the connected, cached session for a project, by id or name. */
  async project(project: string): Promise<ProjectSession> {
    // Resolve the id (may fetch the project list) under a brief guard to avoid duplicate
    // list fetches; the connect itself is per-id so unrelated projects don't block.
    const [id, name] = await this.resolveGuard.runExclusive(() => this.resolveProject(project));
    let session = this.projects.get(id);
    if (session && !session.isAlive) {
      try {
        session.close();
      } catch {
        /* ignore */
      }
      this.projects.delete(id);
      session = undefined;
    }
    if (session) return session;

    let pending = this.connecting.get(id);
    if (!pending) {
      pending = (async () => {
        try {
          const s = await new ProjectSession(this.config, this.sessions, id, name).connect();
          this.projects.set(id, s);
          return s;
        } finally {
          this.connecting.delete(id);
        }
      })();
      this.connecting.set(id, pending);
    }
    return pending;
  }

  private async resolveProject(project: string): Promise<[string, string | undefined]> {
    const id = parseProjectId(project);
    if (id) return [id, undefined];
    const ref = project.trim();
    const match = (list: ProjectSummary[]): ProjectSummary[] => {
      const exact = list.filter((p) => p.name === ref);
      return exact.length ? exact : list.filter((p) => (p.name ?? "").toLowerCase() === ref.toLowerCase());
    };
    const wasFresh = this.projectList === null;
    let list = await this.listProjects(wasFresh);
    let matches = match(list);
    if (matches.length === 0 && !wasFresh) {
      // The cached list may be stale (project created/renamed); refresh once and retry.
      list = await this.listProjects(true);
      matches = match(list);
    }
    if (matches.length === 0) {
      const names = list
        .map((p) => p.name)
        .sort()
        .join(", ");
      throw new ProjectNotFoundError(`no project named ${project} (available: ${names || "none"})`);
    }
    if (matches.length > 1) {
      throw new ProjectNotFoundError(
        `${project} is ambiguous - ${matches.length} projects share that name; use the project id`,
      );
    }
    return [matches[0].id, matches[0].name];
  }

  close(): void {
    for (const session of this.projects.values()) {
      try {
        session.close();
      } catch {
        /* ignore */
      }
    }
    this.projects.clear();
  }

  // -- metadata ---------------------------------------------------------
  async projectInfo(project: string): Promise<ProjectInfo> {
    return (await this.project(project)).projectInfo();
  }

  async listDocuments(project: string, includeFiles = false): Promise<Entity[]> {
    return (await this.project(project)).listDocuments(includeFiles);
  }

  async listFolders(project: string): Promise<FolderInfo[]> {
    return (await this.project(project)).listFolders();
  }

  // -- reading ----------------------------------------------------------
  async readDocument(project: string, path: string): Promise<string> {
    return (await this.project(project)).readDocument(path);
  }

  async getLines(project: string, path: string): Promise<string[]> {
    return (await this.project(project)).getLines(path);
  }

  async documentVersion(project: string, path: string): Promise<number> {
    return (await this.project(project)).documentVersion(path);
  }

  async readLines(project: string, path: string, startLine: number, endLine?: number) {
    return (await this.project(project)).readLines(path, startLine, endLine);
  }

  async outline(project: string, path: string) {
    return (await this.project(project)).outline(path);
  }

  async search(project: string, path: string, query: string, opts?: MatchOptions) {
    return (await this.project(project)).search(path, query, opts);
  }

  async searchProject(project: string, query: string, opts?: ProjectSearchOptions): Promise<ProjectSearchResult> {
    return (await this.project(project)).searchProject(query, opts);
  }

  // -- editing ----------------------------------------------------------
  async insertAt(project: string, path: string, offset: number, text: string, opts?: EditOptions): Promise<Document> {
    return (await this.project(project)).insertAt(path, offset, text, opts);
  }

  async insert(project: string, path: string, line: number, column: number, text: string, opts?: EditOptions): Promise<Document> {
    return (await this.project(project)).insert(path, line, column, text, opts);
  }

  async append(project: string, path: string, text: string, opts?: EditOptions): Promise<Document> {
    return (await this.project(project)).append(path, text, opts);
  }

  async deleteRange(project: string, path: string, start: number, end: number, opts?: EditOptions): Promise<Document> {
    return (await this.project(project)).deleteRange(path, start, end, opts);
  }

  async replaceRange(project: string, path: string, start: number, end: number, text: string, opts?: EditOptions): Promise<Document> {
    return (await this.project(project)).replaceRange(path, start, end, text, opts);
  }

  async replaceText(project: string, path: string, oldStr: string, newStr: string, count = 0, opts?: EditOptions): Promise<number> {
    return (await this.project(project)).replaceText(path, oldStr, newStr, count, opts);
  }

  async setText(project: string, path: string, newText: string, opts?: EditOptions): Promise<Document> {
    return (await this.project(project)).setText(path, newText, opts);
  }

  async deleteLines(project: string, path: string, startLine: number, endLine: number, opts?: EditOptions): Promise<Document> {
    return (await this.project(project)).deleteLines(path, startLine, endLine, opts);
  }

  async resync(project: string, path: string): Promise<Document> {
    return (await this.project(project)).resync(path);
  }

  // -- comments ---------------------------------------------------------
  async addComment(project: string, path: string, start: number, end: number, message: string): Promise<Comment> {
    return (await this.project(project)).addComment(path, start, end, message);
  }

  async listComments(project: string, path: string): Promise<Comment[]> {
    return (await this.project(project)).listComments(path);
  }

  async resolveComments(project: string, path: string, threadIds: string[]): Promise<Comment[]> {
    return (await this.project(project)).resolveComments(path, threadIds);
  }

  async reopenComments(project: string, path: string, threadIds: string[]): Promise<Comment[]> {
    return (await this.project(project)).reopenComments(path, threadIds);
  }

  // -- tracked changes --------------------------------------------------
  /** A document's pending tracked changes, or the whole project's when `path` is omitted. */
  async listTrackedChanges(project: string, path?: string): Promise<TrackedChange[]> {
    return (await this.project(project)).listTrackedChanges(path);
  }

  async acceptTrackedChanges(project: string, path: string, changeIds: string[]): Promise<TrackedChange[]> {
    return (await this.project(project)).acceptTrackedChanges(path, changeIds);
  }

  // -- presence & structure ---------------------------------------------
  async setCursor(project: string, path: string, line: number, column: number): Promise<void> {
    await (await this.project(project)).setCursor(path, line, column);
  }

  async getConnectedUsers(project: string): Promise<ConnectedUser[]> {
    return (await this.project(project)).getConnectedUsers();
  }

  async createDocument(project: string, name: string, folder?: string): Promise<{ _id?: string }> {
    return (await this.project(project)).createDocument(name, folder);
  }

  async uploadFile(
    project: string,
    source: string | Uint8Array,
    folder?: string,
    name?: string,
  ): Promise<{ _id?: string; path: string }> {
    return (await this.project(project)).uploadFile(source, folder, name);
  }

  async createFolder(project: string, name: string, folder?: string): Promise<{ _id?: string }> {
    return (await this.project(project)).createFolder(name, folder);
  }

  async deleteDocument(project: string, path: string): Promise<void> {
    await (await this.project(project)).deleteDocument(path);
  }

  async renameDocument(project: string, path: string, newName: string): Promise<void> {
    await (await this.project(project)).renameDocument(path, newName);
  }

  async setCompileSettings(
    project: string,
    opts: { compiler?: string; rootDoc?: string; imageName?: string },
  ): Promise<ProjectInfo> {
    return (await this.project(project)).setCompileSettings(opts);
  }

  async fetchBuildOutput(project: string, fileName?: string, opts?: CompileOptions) {
    return (await this.project(project)).fetchBuildOutput(fileName, opts);
  }

  async uploadFile(project: string, name: string, data: Uint8Array, folder?: string, overwrite = false, mimeType?: string) {
    return (await this.project(project)).uploadFile(name, data, folder, overwrite, mimeType);
  }

  async downloadFile(project: string, path: string) {
    return (await this.project(project)).downloadFile(path);
  }

  async downloadProjectZip(project: string): Promise<Buffer> {
    return (await this.project(project)).downloadProjectZip();
  }

  // -- history ------------------------------------------------------------
  async history(project: string, opts?: { limit?: number; before?: number; path?: string }) {
    return (await this.project(project)).history(opts);
  }

  async fileAtVersion(project: string, path: string, version: number) {
    return (await this.project(project)).fileAtVersion(path, version);
  }

  async diffFile(project: string, path: string, fromVersion: number, toVersion: number, context?: number) {
    return (await this.project(project)).diffFile(path, fromVersion, toVersion, context);
  }

  async changedFiles(project: string, fromVersion: number, toVersion: number, includeUnchanged = false) {
    return (await this.project(project)).changedFiles(fromVersion, toVersion, includeUnchanged);
  }

  async listLabels(project: string) {
    return (await this.project(project)).listLabels();
  }

  async createLabel(project: string, comment: string, version?: number) {
    return (await this.project(project)).createLabel(comment, version);
  }

  async deleteLabel(project: string, ref: string) {
    return (await this.project(project)).deleteLabel(ref);
  }

  async restoreFile(project: string, path: string, version: number) {
    return (await this.project(project)).restoreFile(path, version);
  }

  async revertFile(project: string, path: string, version: number, expectedVersion?: number) {
    return (await this.project(project)).revertFile(path, version, expectedVersion);
  }

  async restoreProject(project: string, version: number) {
    return (await this.project(project)).restoreProject(version);
  }

  async moveEntity(project: string, path: string, destFolder?: string) {
    return (await this.project(project)).moveEntity(path, destFolder);
  }

  async deleteFolder(project: string, path: string, recursive = false) {
    return (await this.project(project)).deleteFolder(path, recursive);
  }

  // -- compile ----------------------------------------------------------
  /** Recompile a project's root document and return the status plus the parsed log. */
  async compile(project: string, opts?: CompileOptions): Promise<CompileResult> {
    return (await this.project(project)).compile(opts);
  }
}
