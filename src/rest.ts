/**
 * Overleaf REST endpoints: listing projects (account-level) and project-tree mutations
 * (create/delete/rename docs & folders). These need the session cookie plus the
 * `ol-csrfToken` scraped from a page. Transient 5xx responses are retried.
 */

import type { Config } from "./config.js";
import { cookieHeader, type SessionManager } from "./auth.js";
import { ClaudeleafError } from "./errors.js";
import type { ProjectSummary } from "./types.js";
import { sleep } from "./util.js";

const CSRF_RE = /name="ol-csrfToken"\s+content="([^"]+)"/;
const USER_ID_RE = /name="ol-user_id"\s+content="([^"]+)"/;

/**
 * Resolve a server-relative `path` against the configured Overleaf instance and refuse any
 * result on another origin. Requests carry the session cookie, so a path the server sent back
 * (e.g. a compile output URL) must not be able to redirect them: plain concatenation would turn
 * `@evil.example/x` into `https://www.overleaf.com@evil.example/x`, whose host is evil.example.
 */
export function sameOriginUrl(baseUrl: string, path: string): string {
  if (!path.startsWith("/") || path.startsWith("//")) {
    throw new ClaudeleafError(`refusing a non-relative Overleaf path: ${JSON.stringify(path)}`);
  }
  const base = new URL(baseUrl);
  const url = new URL(base.pathname.replace(/\/+$/, "") + path, base.origin);
  if (url.origin !== base.origin) {
    throw new ClaudeleafError(`refusing a request off ${base.origin}: ${JSON.stringify(path)}`);
  }
  return url.toString();
}

type EntityType = "doc" | "file" | "folder";

/** List every project the signed-in account can access (via the dashboard JSON API). */
export async function listProjects(config: Config, sessions: SessionManager): Promise<ProjectSummary[]> {
  return new AccountRestClient(config, sessions).listProjects();
}

interface RawProject {
  id: string;
  name: string;
  accessLevel?: string;
  lastUpdated?: string;
  archived?: boolean;
  trashed?: boolean;
  owner?: { email?: string };
}

/**
 * Cookie + CSRF + retry plumbing shared by the project-level and account-level clients. The CSRF
 * token is scraped from `pageUrl` (a project page, or the dashboard for account operations).
 */
class HttpClient {
  protected csrf: string | null = null;
  protected userId: string | null = null;

  constructor(
    protected readonly config: Config,
    protected readonly sessions: SessionManager,
    protected readonly pageUrl: string,
  ) {}

  protected async cookieHdr(forceRefresh: boolean): Promise<string> {
    const cookies = forceRefresh ? await this.sessions.ensureValid(true) : this.sessions.cookies();
    return cookieHeader(cookies);
  }

  protected async ensureCsrf(forceRefresh = false): Promise<string> {
    if (this.csrf && !forceRefresh) return this.csrf;
    const ch = await this.cookieHdr(forceRefresh);
    const res = await fetch(this.pageUrl, {
      headers: { Cookie: ch, "User-Agent": this.config.userAgent },
      signal: AbortSignal.timeout(this.config.requestTimeout * 1000),
    });
    const html = await res.text();
    const m = CSRF_RE.exec(html);
    this.userId = USER_ID_RE.exec(html)?.[1] ?? this.userId;
    if (!m) {
      if (!forceRefresh) return this.ensureCsrf(true);
      throw new ClaudeleafError("could not obtain CSRF token (session may be invalid)");
    }
    this.csrf = m[1];
    return this.csrf;
  }

  /**
   * The signed-in user's id (`ol-user_id`), read from the same project page as the CSRF
   * token; null if the page does not carry it.
   */
  async currentUserId(): Promise<string | null> {
    if (!this.userId) await this.ensureCsrf(this.csrf !== null);
    return this.userId;
  }

  protected async request(
    method: "GET" | "POST" | "DELETE",
    path: string,
    payload?: object | FormData,
    timeoutMs = this.config.requestTimeout * 1000,
  ): Promise<unknown> {
    const isForm = payload instanceof FormData;
    const url = sameOriginUrl(this.config.baseUrl, path);
    let last: Response | undefined;
    for (let attempt = 0; attempt < 4; attempt++) {
      const refresh =
        attempt > 0 && last !== undefined && (last.status === 401 || last.status === 403);
      const ch = await this.cookieHdr(refresh);
      const headers: Record<string, string> = {
        Cookie: ch,
        "User-Agent": this.config.userAgent,
        Referer: this.pageUrl,
        "X-CSRF-Token": await this.ensureCsrf(refresh),
        Accept: "application/json",
      };
      // For multipart bodies fetch sets Content-Type itself (it needs the boundary).
      if (!isForm) headers["Content-Type"] = "application/json";
      let res: Response;
      try {
        res = await fetch(url, {
          method,
          headers,
          body:
            method === "POST"
              ? isForm
                ? (payload as FormData)
                : JSON.stringify(payload ?? {})
              : undefined,
          signal: AbortSignal.timeout(timeoutMs), // a stalled socket aborts and retries
        });
      } catch (e) {
        if (attempt === 3) throw new ClaudeleafError(`${method} ${path} failed: ${String(e)}`);
        await sleep((attempt + 1) * 500);
        continue;
      }
      last = res;
      if (res.status === 200 || res.status === 204) {
        try {
          return await res.json();
        } catch {
          return {};
        }
      }
      if (res.status === 401 || res.status === 403) {
        this.csrf = null; // token/session stale; force a refresh and retry
        continue;
      }
      if ([429, 500, 502, 503, 504].includes(res.status) && attempt < 3) {
        await sleep((attempt + 1) * 500); // transient; back off and retry
        continue;
      }
      break;
    }
    const body = last ? (await last.text()).slice(0, 200) : "";
    throw new ClaudeleafError(`${method} ${path} failed (${last?.status ?? "?"}): ${body}`);
  }

}

export class RestClient extends HttpClient {
  constructor(
    config: Config,
    sessions: SessionManager,
    private readonly projectId: string,
  ) {
    super(config, sessions, config.projectUrl(projectId));
  }

  createDoc(name: string, parentFolderId: string): Promise<{ _id?: string }> {
    return this.request("POST", `/project/${this.projectId}/doc`, {
      name,
      parent_folder_id: parentFolderId,
    }) as Promise<{ _id?: string }>;
  }

  /** Upload a binary file (image, PDF, ...) into a folder; replaces a same-named file. */
  async uploadFile(
    name: string,
    parentFolderId: string,
    data: Uint8Array,
    mime: string,
  ): Promise<{ _id?: string }> {
    const form = new FormData();
    form.append("relativePath", "null");
    form.append("name", name);
    form.append("type", mime);
    form.append("qqfile", new Blob([data], { type: mime }), name);
    const res = (await this.request(
      "POST",
      `/project/${this.projectId}/upload?folder_id=${encodeURIComponent(parentFolderId)}`,
      form,
      Math.max(this.config.requestTimeout, 120) * 1000,
    )) as { success?: boolean; entity_id?: string; error?: string };
    if (res.success === false || !res.entity_id) {
      throw new ClaudeleafError(`upload of ${name} failed: ${res.error ?? "no entity id returned"}`);
    }
    return { _id: res.entity_id };
  }

  createFolder(name: string, parentFolderId: string): Promise<{ _id?: string }> {
    return this.request("POST", `/project/${this.projectId}/folder`, {
      name,
      parent_folder_id: parentFolderId,
    }) as Promise<{ _id?: string }>;
  }

  async deleteEntity(entityId: string, type: EntityType): Promise<void> {
    await this.request("DELETE", `/project/${this.projectId}/${type}/${entityId}`);
  }

  /**
   * Upload a file (any type) into `folderId`. Overleaf stores text it can edit as a document and
   * everything else as a binary file, and an existing entry with the same name is REPLACED, so
   * callers must check for clashes first. Multipart, hence not routed through `request()`.
   */
  async upload(
    folderId: string,
    name: string,
    data: Uint8Array,
    mimeType = "application/octet-stream",
  ): Promise<{ success?: boolean; entity_id?: string; entity_type?: string; error?: unknown }> {
    let last: Response | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      const refresh = attempt > 0 && last !== undefined && (last.status === 401 || last.status === 403);
      const form = new FormData();
      form.set("relativePath", "null");
      form.set("name", name);
      form.set("type", mimeType);
      form.set("qqfile", new Blob([data], { type: mimeType }), name);
      let res: Response;
      try {
        res = await fetch(
          `${this.config.baseUrl}/project/${this.projectId}/upload?folder_id=${encodeURIComponent(folderId)}`,
          {
            method: "POST",
            headers: {
              Cookie: await this.cookieHdr(refresh),
              "User-Agent": this.config.userAgent,
              Referer: this.pageUrl,
              "X-CSRF-Token": await this.ensureCsrf(refresh),
              Accept: "application/json",
            },
            body: form,
            signal: AbortSignal.timeout(this.config.compileTimeout * 1000), // large files take a while
          },
        );
      } catch (e) {
        if (attempt === 2) throw new ClaudeleafError(`uploading ${name} failed: ${String(e)}`);
        await sleep((attempt + 1) * 500);
        continue;
      }
      last = res;
      if (res.ok) return (await res.json().catch(() => ({}))) as { success?: boolean; entity_id?: string; entity_type?: string };
      if (res.status === 401 || res.status === 403) {
        this.csrf = null;
        continue;
      }
      break;
    }
    const body = last ? (await last.text()).slice(0, 200) : "";
    throw new ClaudeleafError(`uploading ${name} failed (${last?.status ?? "?"}): ${body}`);
  }

  // -- history ----------------------------------------------------------
  /** Raw history entries, newest first. `before` returns entries whose `toV` is at most that version. */
  async historyUpdates(minCount: number, before?: number): Promise<RawHistoryUpdate[]> {
    const q = `min_count=${minCount}` + (before !== undefined ? `&before=${before}` : "");
    return ((await this.request("GET", `/project/${this.projectId}/updates?${q}`)) as { updates?: RawHistoryUpdate[] })
      .updates ?? [];
  }

  /** Chunks turning `from` into `to` for one file; `from === to` yields the whole file unchanged. */
  async historyDiff(pathname: string, from: number, to: number): Promise<RawDiffChunk[]> {
    const q = `pathname=${encodeURIComponent(pathname)}&from=${from}&to=${to}`;
    const r = (await this.request("GET", `/project/${this.projectId}/diff?${q}`)) as { diff?: RawDiffChunk[] };
    return r.diff ?? [];
  }

  async historyFileTreeDiff(from: number, to: number): Promise<RawFileChange[]> {
    const r = (await this.request("GET", `/project/${this.projectId}/filetree/diff?from=${from}&to=${to}`)) as {
      diff?: RawFileChange[];
    };
    return r.diff ?? [];
  }

  async listLabels(): Promise<RawLabel[]> {
    return (await this.request("GET", `/project/${this.projectId}/labels`)) as RawLabel[];
  }

  async createLabel(comment: string, version: number): Promise<RawLabel> {
    return (await this.request("POST", `/project/${this.projectId}/labels`, { comment, version })) as RawLabel;
  }

  async deleteLabel(labelId: string): Promise<void> {
    await this.request("DELETE", `/project/${this.projectId}/labels/${labelId}`);
  }

  /**
   * Restore a file as it was at `version`. A file that no longer exists comes back under its name;
   * one that exists is restored as a NEW copy ("name (Restored on ...)"), never overwritten.
   */
  async restoreFile(pathname: string, version: number): Promise<{ type?: string; id?: string }> {
    return (await this.request("POST", `/project/${this.projectId}/restore_file`, { version, pathname })) as {
      type?: string;
      id?: string;
    };
  }

  /** Put the whole project back as it was at `version` (recorded as a new history entry). */
  async revertProject(version: number): Promise<{ id: string; type: string; path: string }[]> {
    return (await this.request("POST", `/project/${this.projectId}/revert-project`, { version })) as {
      id: string;
      type: string;
      path: string;
    }[];
  }

  /** Change project compile settings; the server rejects unknown values with a 500. */
  async updateSettings(settings: { compiler?: string; rootDocId?: string; imageName?: string }): Promise<void> {
    await this.request("POST", `/project/${this.projectId}/settings`, settings);
  }

  /** Move a doc, file or folder into `folderId` (the destination folder's id). */
  async moveEntity(entityId: string, type: EntityType, folderId: string): Promise<void> {
    await this.request("POST", `/project/${this.projectId}/${type}/${entityId}/move`, {
      folder_id: folderId,
    });
  }

  async renameEntity(entityId: string, type: EntityType, name: string): Promise<void> {
    await this.request("POST", `/project/${this.projectId}/${type}/${entityId}/rename`, { name });
  }

  /** Post a message to a comment thread (creating the thread on its first message). */
  async postThreadMessage(threadId: string, content: string): Promise<void> {
    await this.request("POST", `/project/${this.projectId}/thread/${threadId}/messages`, { content });
  }

  /**
   * Resolve or reopen a comment thread, as the review panel does. The routes are scoped to the
   * doc that anchors the comment; the older project-level `/thread/:id/resolve` 404s on
   * overleaf.com.
   */
  async setThreadResolved(docId: string, threadId: string, resolved: boolean): Promise<void> {
    const action = resolved ? "resolve" : "reopen";
    await this.request("POST", `/project/${this.projectId}/doc/${docId}/thread/${threadId}/${action}`, {});
  }

  /**
   * Accept pending tracked changes of a doc (what the review panel's Accept does). The text is
   * unchanged (an accepted insertion stays, an accepted deletion is already gone); only the
   * ranges lose these changes, and the server broadcasts `accept-changes` to the project.
   */
  async acceptChanges(docId: string, changeIds: string[]): Promise<void> {
    await this.request("POST", `/project/${this.projectId}/doc/${docId}/changes/accept`, { change_ids: changeIds });
  }

  /** Fetch every comment thread in the project, keyed by thread id. */
  async getThreads(): Promise<Record<string, RawThread>> {
    return (await this.request("GET", `/project/${this.projectId}/threads`)) as Record<string, RawThread>;
  }

  /** Trigger a LaTeX compile and return Overleaf's raw response (status + output files). */
  async compile(opts: { draft?: boolean; stopOnFirstError?: boolean }): Promise<RawCompileResponse> {
    return (await this.request(
      "POST",
      `/project/${this.projectId}/compile?auto_compile=true`,
      {
        rootDoc_id: null, // Overleaf compiles the project's configured root document
        draft: opts.draft ?? false,
        check: "silent",
        incrementalCompilesEnabled: true,
        stopOnFirstError: opts.stopOnFirstError ?? false,
      },
      this.config.compileTimeout * 1000, // compiling can take far longer than a normal request
    )) as RawCompileResponse;
  }

  /** GET an output file (e.g. the PDF) as raw bytes. `path` is server-relative, incl. query. */
  async fetchBuffer(path: string): Promise<Buffer> {
    const ch = await this.cookieHdr(false);
    const res = await fetch(sameOriginUrl(this.config.baseUrl, path), {
      headers: {
        Cookie: ch,
        "User-Agent": this.config.userAgent,
        Referer: this.pageUrl,
      },
      signal: AbortSignal.timeout(this.config.compileTimeout * 1000),
    });
    if (!res.ok) throw new ClaudeleafError(`fetching ${path} failed (${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  }

  /** GET an output file (e.g. the log) as text. `path` is server-relative, incl. query. */
  async fetchText(path: string): Promise<string> {
    const ch = await this.cookieHdr(false);
    const res = await fetch(sameOriginUrl(this.config.baseUrl, path), {
      headers: {
        Cookie: ch,
        "User-Agent": this.config.userAgent,
        Referer: this.pageUrl,
      },
      signal: AbortSignal.timeout(this.config.requestTimeout * 1000),
    });
    if (!res.ok) throw new ClaudeleafError(`fetching ${path} failed (${res.status})`);
    return res.text();
  }
}

/** Account-level operations: creating/copying/archiving/deleting projects and managing tags. */
export class AccountRestClient extends HttpClient {
  constructor(config: Config, sessions: SessionManager) {
    super(config, sessions, `${config.baseUrl}/project`);
  }

  /**
   * Every accessible project. Goes through the shared request path, so the CSRF token is cached
   * (not re-scraped from the dashboard on every call) and 429/5xx answers are retried.
   */
  async listProjects(): Promise<ProjectSummary[]> {
    const data = (await this.request("POST", "/api/project", {})) as { projects?: RawProject[] };
    return (data.projects ?? []).map((p) => ({
      id: p.id,
      name: p.name,
      accessLevel: p.accessLevel,
      lastUpdated: p.lastUpdated,
      owner: p.owner?.email,
      archived: Boolean(p.archived),
      trashed: Boolean(p.trashed),
    }));
  }

  async createProject(name: string, template: "none" | "example" = "none"): Promise<{ project_id?: string }> {
    return (await this.request("POST", "/project/new", { projectName: name, template })) as { project_id?: string };
  }

  /** `tags` are tag ids the copy is filed under. */
  async cloneProject(projectId: string, name: string, tags: string[] = []): Promise<{ project_id?: string }> {
    // The clone endpoint wants tag references as {id} objects (verified live); it files the copy under them.
    return (await this.request("POST", `/project/${projectId}/clone`, {
      projectName: name,
      tags: tags.map((id) => ({ id })),
    })) as {
      project_id?: string;
    };
  }

  async renameProject(projectId: string, name: string): Promise<void> {
    await this.request("POST", `/project/${projectId}/rename`, { newProjectName: name });
  }

  async archiveProject(projectId: string): Promise<void> {
    await this.request("POST", `/project/${projectId}/archive`);
  }

  async unarchiveProject(projectId: string): Promise<void> {
    await this.request("DELETE", `/project/${projectId}/archive`);
  }

  async trashProject(projectId: string): Promise<void> {
    await this.request("POST", `/project/${projectId}/trash`);
  }

  async untrashProject(projectId: string): Promise<void> {
    await this.request("DELETE", `/project/${projectId}/trash`);
  }

  /** Permanently delete a project (irreversible). */
  async deleteProject(projectId: string): Promise<void> {
    await this.request("DELETE", `/project/${projectId}`);
  }

  async listTags(): Promise<RawTag[]> {
    return (await this.request("GET", "/tag")) as RawTag[];
  }

  async createTag(name: string, color?: string): Promise<RawTag> {
    return (await this.request("POST", "/tag", color ? { name, color } : { name })) as RawTag;
  }

  async renameTag(tagId: string, name: string): Promise<void> {
    await this.request("POST", `/tag/${tagId}/rename`, { name });
  }

  async deleteTag(tagId: string): Promise<void> {
    await this.request("DELETE", `/tag/${tagId}`);
  }

  async tagProject(tagId: string, projectId: string): Promise<void> {
    await this.request("POST", `/tag/${tagId}/project/${projectId}`);
  }

  async untagProject(tagId: string, projectId: string): Promise<void> {
    await this.request("DELETE", `/tag/${tagId}/project/${projectId}`);
  }
}

export interface RawHistoryUpdate {
  fromV: number;
  toV: number;
  meta?: {
    users?: { first_name?: string; last_name?: string; email?: string; id?: string }[];
    start_ts?: number;
    end_ts?: number;
    origin?: { kind?: string };
  };
  labels?: RawLabel[];
  pathnames?: string[];
  project_ops?: {
    add?: { pathname: string };
    remove?: { pathname: string };
    rename?: { pathname: string; newPathname: string };
  }[];
}

export interface RawDiffChunk {
  u?: string;
  i?: string;
  d?: string;
  meta?: { users?: { first_name?: string; last_name?: string; email?: string }[] };
  binary?: boolean;
}

export interface RawFileChange {
  pathname: string;
  operation?: string;
  newPathname?: string;
}

export interface RawLabel {
  id: string;
  comment: string;
  version: number;
  user_id?: string;
  user_display_name?: string;
  created_at?: string;
}

export interface RawTag {
  _id: string;
  name: string;
  color?: string;
  project_ids?: string[];
}

interface RawOutputFile {
  path: string;
  type?: string;
  build?: string;
  url: string;
}

export interface RawCompileResponse {
  status: string;
  outputFiles?: RawOutputFile[];
  clsiServerId?: string;
  compileGroup?: string;
  outputUrlPrefix?: string;
}

export interface RawThreadMessage {
  id?: string;
  content: string;
  timestamp?: number;
  user_id?: string;
  user?: { id?: string; first_name?: string; last_name?: string; email?: string };
}

export interface RawThread {
  messages?: RawThreadMessage[];
  resolved?: boolean;
  resolved_at?: string;
  resolved_by_user?: { id?: string; first_name?: string; email?: string };
}
