/**
 * MCP server exposing Overleaf to Claude.
 *
 * A thin wrapper over {@link OverleafClient}. One account-scoped client is shared across
 * calls; every project/document tool takes a `project` (id or name), so one server works
 * across all of the account's projects. Sign in first with `claudeleaf login` - the tools
 * reuse that cached session (they will not pop a browser).
 *
 * Positions: `line`/`column` are 0-based; `offset`/`start`/`end` are character offsets.
 */

import path from "node:path";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { OverleafClient } from "./client.js";
import { Config } from "./config.js";
import { readLocalFile, saveDownload } from "./files.js";
import { parsePageSpec, renderPdfPages } from "./render.js";
import { COMPILERS } from "./types.js";

/** Cap on images returned by one overleaf_render_pdf call (each costs context). */
const MAX_RENDER_PAGES = 6;

let client: OverleafClient | null = null;

function getClient(): OverleafClient {
  if (!client) client = new OverleafClient(Config.fromEnv());
  return client;
}

/** Optimistic lock shared by every write tool. */
const expectedVersion = z
  .number()
  .int()
  .optional()
  .describe(
    "Version of the document you last read (from overleaf_read_document, overleaf_read_lines or a previous " +
      "edit's result). If the document changed since - e.g. a collaborator edited it - the edit is refused " +
      "with a conflict instead of overwriting their work. Omit to edit unconditionally.",
  );

function result(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: "text" as const, text }] };
}

/** Shared schema fragment: submit the edit as a review-mode tracked change (suggestion). */
const trackChanges = z
  .boolean()
  .optional()
  .describe(
    "Submit as a tracked change (review-mode suggestion) instead of a direct edit, for a " +
      "human to accept or reject. Inserts become tracked insertions; deletions keep the removed " +
      "text struck through. Requires track changes to be available on the project (premium). " +
      "Every text edit is refused, with nothing sent, if it would touch a co-author's pending " +
      "suggestion (see overleaf_list_tracked_changes); then ask the human instead of working " +
      "around it. The signed-in user's own suggestions are not protected: editing inside one " +
      "extends or shrinks it, as in the Overleaf editor.",
  );

/** Shared schema fragment: let the edit touch a co-author's pending suggestion. */
const overwriteTrackedChanges = z
  .boolean()
  .optional()
  .describe(
    "Let this edit change text inside a co-author's pending tracked change (suggestion), which " +
      "silently rewrites or removes it (Overleaf tells the author it was rejected). Only set " +
      "this when the user explicitly said to override that co-author's suggestion; never to " +
      "get past a refused edit on your own. Not needed for the user's own suggestions.",
  );

export function createServer(): McpServer {
  const server = new McpServer({ name: "claudeleaf", version: "0.5.0" });

  server.registerTool(
    "overleaf_list_projects",
    {
      description:
        "List every Overleaf project the signed-in account can access (id, name, access, archived/trashed) with " +
        "the names of the tags each is filed under. Pass `tag` (name or id) to list only the projects under that tag.",
      inputSchema: { tag: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ tag }) => result(await getClient().listProjectsWithTags(tag)),
  );

  server.registerTool(
    "overleaf_list_tags",
    {
      description:
        "List the tags available in the account (id, name, colour, how many projects are filed under each). " +
        "Use overleaf_list_projects with `tag` to see which projects.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => result((await getClient().listTags()).map(({ projectIds: _ids, ...t }) => t)),
  );

  server.registerTool(
    "overleaf_create_tag",
    {
      description: "Create a tag, optionally with a hex colour like #1a2b3c.",
      inputSchema: { name: z.string(), color: z.string().optional() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ name, color }) => result({ ok: true, ...(await getClient().createTag(name, color)) }),
  );

  server.registerTool(
    "overleaf_rename_tag",
    {
      description: "Rename a tag (`tag` is its name or id).",
      inputSchema: { tag: z.string(), newName: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ tag, newName }) => result({ ok: true, ...(await getClient().renameTag(tag, newName)) }),
  );

  server.registerTool(
    "overleaf_delete_tag",
    {
      description: "Delete a tag. Only the label is removed; the projects filed under it are left untouched.",
      inputSchema: { tag: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ tag }) => result({ ok: true, deleted: (await getClient().deleteTag(tag)).name }),
  );

  server.registerTool(
    "overleaf_tag_project",
    {
      description:
        "File a project under an existing tag (create it first with overleaf_create_tag), or with remove=true take " +
        "it out of that tag.",
      inputSchema: { project: z.string(), tag: z.string(), remove: z.boolean().optional() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ project, tag, remove }) => result({ ok: true, ...(await getClient().tagProject(project, tag, remove ?? false)) }),
  );

  server.registerTool(
    "overleaf_create_project",
    {
      description: "Create a new project. `template` is 'none' (blank, default) or 'example' (a small example project).",
      inputSchema: { name: z.string(), template: z.enum(["none", "example"]).optional() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ name, template }) => result({ ok: true, ...(await getClient().createProject(name, template ?? "none")) }),
  );

  server.registerTool(
    "overleaf_copy_project",
    {
      description: "Copy a project (files and settings) under a new name; `tags` are tag names/ids to file the copy under.",
      inputSchema: { project: z.string(), newName: z.string(), tags: z.array(z.string()).optional() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ project, newName, tags }) => result({ ok: true, ...(await getClient().copyProject(project, newName, tags ?? [])) }),
  );

  server.registerTool(
    "overleaf_rename_project",
    {
      description: "Rename a project.",
      inputSchema: { project: z.string(), newName: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ project, newName }) => result({ ok: true, ...(await getClient().renameProject(project, newName)) }),
  );

  server.registerTool(
    "overleaf_archive_project",
    {
      description: "Archive a project (hide it from the dashboard; nothing is deleted). archived=false brings it back.",
      inputSchema: { project: z.string(), archived: z.boolean().optional() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ project, archived }) => result({ ok: true, ...(await getClient().setArchived(project, archived ?? true)) }),
  );

  server.registerTool(
    "overleaf_trash_project",
    {
      description: "Move a project to the trash (recoverable). trashed=false restores it. Permanent deletion is overleaf_delete_project.",
      inputSchema: { project: z.string(), trashed: z.boolean().optional() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ project, trashed }) => result({ ok: true, ...(await getClient().setTrashed(project, trashed ?? true)) }),
  );

  server.registerTool(
    "overleaf_delete_project",
    {
      description:
        "PERMANENTLY delete a project and all its files - this cannot be undone (prefer overleaf_trash_project or " +
        "overleaf_archive_project). `confirmName` must be exactly the project's current name, and only the owner can delete.",
      inputSchema: { project: z.string(), confirmName: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ project, confirmName }) => result({ ok: true, deleted: await getClient().deleteProject(project, confirmName) }),
  );

  server.registerTool(
    "overleaf_project_info",
    {
      description:
        "Get metadata about a project (name, owner, members, compiler, main file `rootDoc`, TeX Live image). " +
        "`project` is an id or name.",
      inputSchema: { project: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ project }) => result(await getClient().projectInfo(project)),
  );

  server.registerTool(
    "overleaf_list_documents",
    {
      description:
        "List the documents in a project. Set includeFiles=true to also list binary files. Set " +
        "includeFolders=true to get {documents, folders} instead, where folders lists every folder " +
        "(including empty ones) with its path.",
      inputSchema: {
        project: z.string(),
        includeFiles: z.boolean().optional(),
        includeFolders: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ project, includeFiles, includeFolders }) => {
      const documents = await getClient().listDocuments(project, includeFiles ?? false);
      if (!includeFolders) return result(documents);
      return result({ documents, folders: await getClient().listFolders(project) });
    },
  );

  server.registerTool(
    "overleaf_read_document",
    {
      description:
        "Read the full text of a document, identified by its path (e.g. 'main.tex') or id. Returns " +
        "{path, version, totalLines, text}; pass `version` as expectedVersion to later edits to detect concurrent changes.",
      inputSchema: { project: z.string(), path: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ project, path }) => {
      const r = await getClient().readLines(project, path, 0);
      return result({ path: r.path, version: r.version, totalLines: r.totalLines, text: r.text });
    },
  );

  server.registerTool(
    "overleaf_read_lines",
    {
      description:
        "Read lines startLine..endLine (0-based, inclusive; endLine defaults to the last line) of a " +
        "document, with its current version and total line count. Use overleaf_outline to find a section's range.",
      inputSchema: {
        project: z.string(),
        path: z.string(),
        startLine: z.number().int(),
        endLine: z.number().int().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ project, path, startLine, endLine }) =>
      result(await getClient().readLines(project, path, startLine, endLine)),
  );

  server.registerTool(
    "overleaf_outline",
    {
      description:
        "List a LaTeX document's sectioning commands (\\part ... \\subparagraph) with title and the " +
        "0-based line range each section spans, ready to pass to overleaf_read_lines. Commented-out headings are ignored.",
      inputSchema: { project: z.string(), path: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ project, path }) => result(await getClient().outline(project, path)),
  );

  server.registerTool(
    "overleaf_search",
    {
      description:
        "Find every occurrence of a string in ONE document (a literal by default, or a JavaScript regex with " +
        "regex=true; caseSensitive defaults to true). Returns offset/line/column (0-based) and length. To search " +
        "the whole project use overleaf_search_project.",
      inputSchema: {
        project: z.string(),
        path: z.string(),
        query: z.string(),
        regex: z.boolean().optional(),
        caseSensitive: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ project, path, query, regex, caseSensitive }) =>
      result(await getClient().search(project, path, query, { regex, caseSensitive })),
  );

  server.registerTool(
    "overleaf_search_project",
    {
      description:
        "Search every document of a project for a string (literal by default, or a JavaScript regex with " +
        "regex=true; caseSensitive defaults to true; regexes match within lines). `glob` restricts the files, e.g. " +
        "'*.tex', '*.bib' or 'chapters/**'. `context` adds 0-5 lines around each match; at most maxMatches (default " +
        "100, max 1000) matches are returned, with truncated=true if more exist. Matches carry 0-based line/column, " +
        "so they can be fed to overleaf_read_lines. Reads the live text, so a just-made edit is found.",
      inputSchema: {
        project: z.string(),
        query: z.string(),
        regex: z.boolean().optional(),
        caseSensitive: z.boolean().optional(),
        glob: z.string().optional(),
        context: z.number().int().min(0).max(5).optional(),
        maxMatches: z.number().int().min(1).max(1000).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ project, query, ...opts }) => result(await getClient().searchProject(project, query, opts)),
  );

  server.registerTool(
    "overleaf_insert_text",
    {
      description: "Insert text at a 0-based line and column. Collaborators see the edit live.",
      inputSchema: { project: z.string(), path: z.string(), line: z.number().int(), column: z.number().int(), text: z.string(), trackChanges, overwriteTrackedChanges, expectedVersion },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ project, path, line, column, text, trackChanges, overwriteTrackedChanges, expectedVersion }) => {
      const doc = await getClient().insert(project, path, line, column, text, { trackChanges, overwriteTrackedChanges, expectedVersion });
      return result({ ok: true, path: doc.path, version: doc.version, length: doc.length });
    },
  );

  server.registerTool(
    "overleaf_append_text",
    {
      description: "Append text to the end of a document (a newline is added if needed).",
      inputSchema: { project: z.string(), path: z.string(), text: z.string(), trackChanges, overwriteTrackedChanges, expectedVersion },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ project, path, text, trackChanges, overwriteTrackedChanges, expectedVersion }) => {
      const doc = await getClient().append(project, path, text, { trackChanges, overwriteTrackedChanges, expectedVersion });
      return result({ ok: true, path: doc.path, version: doc.version, length: doc.length });
    },
  );

  server.registerTool(
    "overleaf_replace_text",
    {
      description: "Replace literal occurrences of `old` with `new`. count=0 replaces all.",
      inputSchema: { project: z.string(), path: z.string(), old: z.string(), new: z.string(), count: z.number().int().optional(), trackChanges, overwriteTrackedChanges, expectedVersion },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ project, path, old, new: newStr, count, trackChanges, overwriteTrackedChanges, expectedVersion }) => {
      const n = await getClient().replaceText(project, path, old, newStr, count ?? 0, { trackChanges, overwriteTrackedChanges, expectedVersion });
      const version = await getClient().documentVersion(project, path);
      return result({ ok: true, path, replaced: n, version });
    },
  );

  server.registerTool(
    "overleaf_replace_range",
    {
      description: "Replace the text between character offsets [start, end) with `text`.",
      inputSchema: { project: z.string(), path: z.string(), start: z.number().int(), end: z.number().int(), text: z.string(), trackChanges, overwriteTrackedChanges, expectedVersion },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ project, path, start, end, text, trackChanges, overwriteTrackedChanges, expectedVersion }) => {
      const doc = await getClient().replaceRange(project, path, start, end, text, { trackChanges, overwriteTrackedChanges, expectedVersion });
      return result({ ok: true, path: doc.path, version: doc.version, length: doc.length });
    },
  );

  server.registerTool(
    "overleaf_delete_range",
    {
      description: "Delete the text between character offsets [start, end).",
      inputSchema: { project: z.string(), path: z.string(), start: z.number().int(), end: z.number().int(), trackChanges, overwriteTrackedChanges, expectedVersion },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ project, path, start, end, trackChanges, overwriteTrackedChanges, expectedVersion }) => {
      const doc = await getClient().deleteRange(project, path, start, end, { trackChanges, overwriteTrackedChanges, expectedVersion });
      return result({ ok: true, path: doc.path, version: doc.version, length: doc.length });
    },
  );

  server.registerTool(
    "overleaf_delete_lines",
    {
      description: "Delete 0-based lines startLine..endLine (inclusive).",
      inputSchema: { project: z.string(), path: z.string(), startLine: z.number().int(), endLine: z.number().int(), trackChanges, overwriteTrackedChanges, expectedVersion },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ project, path, startLine, endLine, trackChanges, overwriteTrackedChanges, expectedVersion }) => {
      const doc = await getClient().deleteLines(project, path, startLine, endLine, { trackChanges, overwriteTrackedChanges, expectedVersion });
      return result({ ok: true, path: doc.path, version: doc.version, length: doc.length });
    },
  );

  server.registerTool(
    "overleaf_set_document",
    {
      description: "Replace a document's entire contents with `content` (sent as a minimal diff).",
      inputSchema: { project: z.string(), path: z.string(), content: z.string(), trackChanges, overwriteTrackedChanges, expectedVersion },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ project, path, content, trackChanges, overwriteTrackedChanges, expectedVersion }) => {
      const doc = await getClient().setText(project, path, content, { trackChanges, overwriteTrackedChanges, expectedVersion });
      return result({ ok: true, path: doc.path, version: doc.version, length: doc.length });
    },
  );

  server.registerTool(
    "overleaf_create_document",
    {
      description: "Create a new document. `folder` is a folder path, or omit for the project root.",
      inputSchema: { project: z.string(), name: z.string(), folder: z.string().optional() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ project, name, folder }) => {
      const res = await getClient().createDocument(project, name, folder);
      return result({ ok: true, name, id: res._id });
    },
  );

  server.registerTool(
    "overleaf_upload_file",
    {
      description:
        "Upload an image/figure (png, jpg, gif, svg, pdf, eps; max 50 MB) so LaTeX can \\includegraphics it. " +
        "Give `path` (a local file path) or `base64` + `name`. `folder` defaults to the project root. " +
        "A same-named file in the folder is replaced.",
      inputSchema: {
        project: z.string(),
        path: z.string().optional(),
        base64: z.string().optional(),
        name: z.string().optional(),
        folder: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ project, path, base64, name, folder }) => {
      if (!path === !base64) throw new Error("provide exactly one of `path` or `base64`");
      const source = path ?? Buffer.from(base64 as string, "base64");
      const res = await getClient().uploadFile(project, source, folder, name);
      return result({ ok: true, path: res.path, id: res._id });
    },
  );

  server.registerTool(
    "overleaf_create_folder",
    {
      description: "Create a folder. `folder` is the parent folder path, or omit for the project root.",
      inputSchema: { project: z.string(), name: z.string(), folder: z.string().optional() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ project, name, folder }) => {
      const res = await getClient().createFolder(project, name, folder);
      return result({ ok: true, name, id: res._id });
    },
  );

  server.registerTool(
    "overleaf_move",
    {
      description:
        "Move a document, file or folder into another folder. `path` is the item's path; `folder` is the " +
        "destination folder path, or omit/'/' for the project root. Refuses if the name already exists at " +
        "the destination or a folder would move into itself. Moving does not rewrite \\input / " +
        "\\includegraphics paths in the LaTeX sources - fix those afterwards.",
      inputSchema: { project: z.string(), path: z.string(), folder: z.string().optional() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ project, path, folder }) => result({ ok: true, ...(await getClient().moveEntity(project, path, folder)) }),
  );

  server.registerTool(
    "overleaf_delete_folder",
    {
      description:
        "Delete a folder by path. A non-empty folder is refused unless recursive=true, which deletes " +
        "everything inside it (subfolders, documents and files) - check overleaf_list_documents first.",
      inputSchema: { project: z.string(), path: z.string(), recursive: z.boolean().optional() },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ project, path, recursive }) =>
      result({ ok: true, ...(await getClient().deleteFolder(project, path, recursive ?? false)) }),
  );

  server.registerTool(
    "overleaf_delete_document",
    {
      description: "Delete a document or file from a project (use overleaf_delete_folder for folders).",
      inputSchema: { project: z.string(), path: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ project, path }) => {
      await getClient().deleteDocument(project, path);
      return result({ ok: true, deleted: path });
    },
  );

  server.registerTool(
    "overleaf_rename_document",
    {
      description: "Rename a document or file.",
      inputSchema: { project: z.string(), path: z.string(), newName: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ project, path, newName }) => {
      await getClient().renameDocument(project, path, newName);
      return result({ ok: true, path, newName });
    },
  );

  server.registerTool(
    "overleaf_connected_users",
    {
      description: "List users currently connected to a project (name, email, cursor position).",
      inputSchema: { project: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ project }) => result(await getClient().getConnectedUsers(project)),
  );

  server.registerTool(
    "overleaf_add_comment",
    {
      description:
        "Attach a comment to a span of text (like selecting text in the editor and commenting). " +
        "`start`/`end` are character offsets into the `\\n`-joined document — use overleaf_search " +
        "to find them. The commented text is not changed; the comment appears in Overleaf's review " +
        "panel, attributed to the signed-in user.",
      inputSchema: { project: z.string(), path: z.string(), start: z.number().int(), end: z.number().int(), message: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ project, path, start, end, message }) => {
      const c = await getClient().addComment(project, path, start, end, message);
      return result({ ok: true, threadId: c.threadId, commented: c.text, line: c.line, column: c.column });
    },
  );

  server.registerTool(
    "overleaf_list_comments",
    {
      description:
        "List the comments anchored in a document — each with its commented text span, position " +
        "(offset/line/column), resolved state, and thread of messages.",
      inputSchema: { project: z.string(), path: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ project, path }) => result(await getClient().listComments(project, path)),
  );

  server.registerTool(
    "overleaf_resolve_comments",
    {
      description:
        "Resolve comment threads in a document by thread id, like Resolve in Overleaf's review " +
        "panel: the comment leaves the open list but keeps its messages and can be reopened with " +
        "overleaf_reopen_comments. Only resolve threads the user asked you to close — resolving a " +
        "co-author's open question hides it from them. Take thread ids from " +
        "overleaf_list_comments; if any id is not a comment in the document, nothing is changed. " +
        "Threads already resolved are left as they are. Returns the affected comments.",
      inputSchema: { project: z.string(), path: z.string(), threadIds: z.array(z.string()).min(1) },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ project, path, threadIds }) => {
      const done = await getClient().resolveComments(project, path, threadIds);
      return result({ resolved: done.length, comments: done });
    },
  );

  server.registerTool(
    "overleaf_reopen_comments",
    {
      description:
        "Reopen resolved comment threads in a document by thread id, undoing " +
        "overleaf_resolve_comments. If any id is not a comment in the document, nothing is " +
        "changed. Returns the affected comments.",
      inputSchema: { project: z.string(), path: z.string(), threadIds: z.array(z.string()).min(1) },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ project, path, threadIds }) => {
      const done = await getClient().reopenComments(project, path, threadIds);
      return result({ reopened: done.length, comments: done });
    },
  );

  server.registerTool(
    "overleaf_list_tracked_changes",
    {
      description:
        "List pending tracked changes (review-mode suggestions) of a document, or of every " +
        "document in the project when `path` is omitted — each with id, path, kind (insert: text " +
        "in the document; delete: text removed but kept as a suggestion), the text, position " +
        "(offset/line/column), author and time. Edits that would touch a co-author's one are " +
        "refused, so check here before editing text a collaborator may have suggested changes to.",
      inputSchema: { project: z.string(), path: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ project, path }) => result(await getClient().listTrackedChanges(project, path)),
  );

  server.registerTool(
    "overleaf_accept_tracked_changes",
    {
      description:
        "Accept pending tracked changes (suggestions) in a document by id, like Accept in " +
        "Overleaf's review panel: an insertion becomes plain text, a deletion becomes final; the " +
        "suggestion is gone and cannot be rejected afterwards. Only accept changes the user " +
        "explicitly told you to accept (e.g. by author, date or id) — accepting a co-author's " +
        "suggestion is a review decision. Take ids from overleaf_list_tracked_changes; if any id " +
        "is not pending in the document, nothing is accepted. Returns the accepted changes.",
      inputSchema: { project: z.string(), path: z.string(), changeIds: z.array(z.string()).min(1) },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async ({ project, path, changeIds }) => {
      const accepted = await getClient().acceptTrackedChanges(project, path, changeIds);
      return result({ accepted: accepted.length, changes: accepted });
    },
  );

  server.registerTool(
    "overleaf_set_compile_settings",
    {
      description:
        "Change how a project compiles: `compiler` (pdflatex, latex, xelatex or lualatex), `rootDoc` (path of " +
        "the main .tex file Overleaf compiles) and/or `imageName` (TeX Live image such as 'texlive-full:2026.1'; " +
        "see the current one in overleaf_project_info). Pass at least one. Returns the resulting project info.",
      inputSchema: {
        project: z.string(),
        compiler: z.enum(COMPILERS).optional(),
        rootDoc: z.string().optional(),
        imageName: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ project, compiler, rootDoc, imageName }) =>
      result(await getClient().setCompileSettings(project, { compiler, rootDoc, imageName })),
  );

  server.registerTool(
    "overleaf_render_pdf",
    {
      description:
        "Compile the project and return the requested PDF pages as images, so you can SEE the result and " +
        "judge layout problems (text in the margins, figures off the page, clipped tables, bad spacing). " +
        "`pages` is e.g. '1', '2-4' or '1,3,5-6' (default '1', at most " + MAX_RENDER_PAGES + " pages per call); " +
        "`dpi` 50-200 (default 100). If the build produced no PDF, returns the errors instead.",
      inputSchema: {
        project: z.string(),
        pages: z.string().optional(),
        dpi: z.number().int().min(50).max(200).optional(),
      },
      annotations: { readOnlyHint: true, idempotentHint: false },
    },
    async ({ project, pages, dpi }) => {
      const { result: build, data } = await getClient().fetchBuildOutput(project, "output.pdf");
      const summary = {
        status: build.status,
        success: build.success,
        errors: build.errors.slice(0, 10),
        errorCount: build.errors.length,
        badBoxCount: build.badBoxes.length,
      };
      if (!data) return result({ ...summary, note: "the build produced no PDF - fix the errors first" });
      const rendered = await renderPdfPages(
        data,
        (total) => parsePageSpec(pages ?? "1", total).slice(0, MAX_RENDER_PAGES),
        dpi ?? 100,
      );
      const meta = {
        ...summary,
        totalPages: rendered.totalPages,
        rendered: rendered.pages.map((p) => ({ page: p.page, width: p.width, height: p.height })),
      };
      return {
        content: [
          { type: "text" as const, text: JSON.stringify(meta, null, 2) },
          ...rendered.pages.flatMap((p) => [
            { type: "text" as const, text: `Page ${p.page} of ${rendered.totalPages}` },
            { type: "image" as const, data: Buffer.from(p.png).toString("base64"), mimeType: "image/png" },
          ]),
        ],
      };
    },
  );

  server.registerTool(
    "overleaf_upload_file",
    {
      description:
        "Upload a file of any type (images, PDFs, .bib, data, ...) into a project. Give EITHER `localPath` (a file on " +
        "this machine; `name` defaults to its file name) OR `contentBase64` plus a `name`. `folder` is the destination " +
        "folder path (omit for the root). Overleaf keeps editable text as a document and everything else as a binary " +
        "file. An existing file of the same name is only replaced with overwrite=true. Max 50 MB.",
      inputSchema: {
        project: z.string(),
        localPath: z.string().optional(),
        contentBase64: z.string().optional(),
        name: z.string().optional(),
        folder: z.string().optional(),
        overwrite: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ project, localPath, contentBase64, name, folder, overwrite }) => {
      if ((localPath === undefined) === (contentBase64 === undefined)) {
        throw new Error("pass exactly one of localPath or contentBase64");
      }
      const fileName = name ?? (localPath ? path.basename(localPath) : undefined);
      if (!fileName) throw new Error("`name` is required with contentBase64");
      const data = localPath !== undefined ? await readLocalFile(localPath) : Buffer.from(contentBase64!, "base64");
      const r = await getClient().uploadFile(project, fileName, data, folder, overwrite ?? false);
      return result({ ok: true, ...r, bytes: data.length });
    },
  );

  server.registerTool(
    "overleaf_download_file",
    {
      description:
        "Save a document or binary file of the project on this machine. `saveAs` is RELATIVE to the download " +
        "directory (default: <project id>/<path>); files can only be written there. An existing file is only " +
        "replaced with overwrite=true. Returns the absolute path.",
      inputSchema: {
        project: z.string(),
        path: z.string(),
        saveAs: z.string().optional(),
        overwrite: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ project, path: filePath, saveAs, overwrite }) => {
      const f = await getClient().downloadFile(project, filePath);
      const id = (await getClient().projectInfo(project)).id;
      const saved = await saveDownload(Config.fromEnv(), saveAs ?? `${id}/${f.path}`, f.data, overwrite ?? false);
      return result({ ok: true, path: saved, bytes: f.data.length, type: f.type });
    },
  );

  server.registerTool(
    "overleaf_download_project",
    {
      description:
        "Save the whole project as a .zip on this machine (like the editor's Download source). `saveAs` is " +
        "RELATIVE to the download directory (default: <project id>/project.zip); overwrite=true to replace.",
      inputSchema: { project: z.string(), saveAs: z.string().optional(), overwrite: z.boolean().optional() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ project, saveAs, overwrite }) => {
      const zip = await getClient().downloadProjectZip(project);
      const id = (await getClient().projectInfo(project)).id;
      const saved = await saveDownload(Config.fromEnv(), saveAs ?? `${id}/project.zip`, zip, overwrite ?? false);
      return result({ ok: true, path: saved, bytes: zip.length });
    },
  );

  server.registerTool(
    "overleaf_download_output",
    {
      description:
        "Compile the project and save a build output (output.pdf, output.log, output.aux, ...) on this machine. " +
        "`saveAs` is a path RELATIVE to the download directory (default: <project id>/<file>); files can only be " +
        "written there. An existing file is only replaced with overwrite=true. Returns the absolute path.",
      inputSchema: {
        project: z.string(),
        file: z.string().optional(),
        saveAs: z.string().optional(),
        overwrite: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ project, file, saveAs, overwrite }) => {
      const name = file ?? "output.pdf";
      const { result: build, data } = await getClient().fetchBuildOutput(project, name);
      if (!data) {
        return result({
          ok: false,
          status: build.status,
          error: `the build has no ${name}`,
          available: build.outputFiles.map((f) => f.path),
        });
      }
      const id = (await getClient().projectInfo(project)).id;
      const saved = await saveDownload(Config.fromEnv(), saveAs ?? `${id}/${name}`, data, overwrite ?? false);
      return result({ ok: true, path: saved, bytes: data.length, status: build.status });
    },
  );

  // ---- history & labels ----
  server.registerTool(
    "overleaf_history_list",
    {
      description:
        "The project's history, newest first: each entry spans fromVersion..toVersion and says who changed what " +
        "(edited / added / removed / renamed files), when, and any labels. `limit` (default 20, max 100) per page; pass " +
        "the returned nextBefore as `before` for older entries. `path` keeps only entries that touched that file. Use the " +
        "version numbers with overleaf_history_read / _diff / _restore_* and overleaf_label_create.",
      inputSchema: {
        project: z.string(),
        limit: z.number().int().min(1).max(100).optional(),
        before: z.number().int().min(0).optional(),
        path: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ project, limit, before, path: p }) => result(await getClient().history(project, { limit, before, path: p })),
  );

  server.registerTool(
    "overleaf_history_changes",
    {
      description:
        "Which files differ between two history versions (operation: edited, added, removed or renamed). " +
        "includeUnchanged=true lists every file.",
      inputSchema: {
        project: z.string(),
        fromVersion: z.number().int().min(0),
        toVersion: z.number().int().min(0),
        includeUnchanged: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ project, fromVersion, toVersion, includeUnchanged }) =>
      result(await getClient().changedFiles(project, fromVersion, toVersion, includeUnchanged ?? false)),
  );

  server.registerTool(
    "overleaf_history_read",
    {
      description: "A text document as it was at a history version (read-only; nothing is changed).",
      inputSchema: { project: z.string(), path: z.string(), version: z.number().int().min(0) },
      annotations: { readOnlyHint: true },
    },
    async ({ project, path: p, version }) =>
      result({ path: p, version, text: await getClient().fileAtVersion(project, p, version) }),
  );

  server.registerTool(
    "overleaf_history_diff",
    {
      description:
        "What changed in one text file between two history versions, as chunks (unchanged / added / removed, with " +
        "authors). Long unchanged stretches are shortened to `context` characters (default 80; -1 keeps everything).",
      inputSchema: {
        project: z.string(),
        path: z.string(),
        fromVersion: z.number().int().min(0),
        toVersion: z.number().int().min(0),
        context: z.number().int().min(-1).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ project, path: p, fromVersion, toVersion, context }) =>
      result(await getClient().diffFile(project, p, fromVersion, toVersion, context)),
  );

  server.registerTool(
    "overleaf_label_list",
    {
      description: "List the project's history labels (named versions), newest first.",
      inputSchema: { project: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ project }) => result(await getClient().listLabels(project)),
  );

  server.registerTool(
    "overleaf_label_create",
    {
      description:
        "Label a history version so it can be found and restored later. `version` defaults to the latest; labelling " +
        "before a risky change is a cheap safety net.",
      inputSchema: { project: z.string(), comment: z.string(), version: z.number().int().min(0).optional() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ project, comment, version }) => result({ ok: true, ...(await getClient().createLabel(project, comment, version)) }),
  );

  server.registerTool(
    "overleaf_label_delete",
    {
      description: "Delete a history label, by its id or by its exact comment (when unique). The history itself is untouched.",
      inputSchema: { project: z.string(), label: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ project, label }) => result({ ok: true, deleted: await getClient().deleteLabel(project, label) }),
  );

  server.registerTool(
    "overleaf_history_restore_file",
    {
      description:
        "Bring a file back as it was at a history version. A deleted file returns under its old name; a file that " +
        "still exists is restored as a NEW copy named 'name (Restored on ...)' and the current file is left untouched. " +
        "To roll a current text document back in place use overleaf_history_revert_file.",
      inputSchema: { project: z.string(), path: z.string(), version: z.number().int().min(0) },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ project, path: p, version }) => result({ ok: true, ...(await getClient().restoreFile(project, p, version)) }),
  );

  server.registerTool(
    "overleaf_history_revert_file",
    {
      description:
        "Replace a text document's CURRENT content with its content at a history version (in place; the overwritten " +
        "text stays recoverable from the history). Pass expectedVersion (from overleaf_read_document) to refuse if a " +
        "collaborator changed the file meanwhile.",
      inputSchema: { project: z.string(), path: z.string(), version: z.number().int().min(0), expectedVersion },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ project, path: p, version, expectedVersion: ev }) => {
      const doc = await getClient().revertFile(project, p, version, ev);
      return result({ ok: true, path: doc.path, revertedTo: version, version: doc.version, length: doc.length });
    },
  );

  server.registerTool(
    "overleaf_history_restore_project",
    {
      description:
        "Put the WHOLE project back as it was at a history version, replacing files that changed since. It is " +
        "recorded as a new history entry, and a label 'Before restoring to version N' marks the state it replaced, " +
        "so it can be undone. Requires confirm=true; check overleaf_history_changes first.",
      inputSchema: { project: z.string(), version: z.number().int().min(0), confirm: z.boolean() },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ project, version, confirm }) => {
      if (confirm !== true) throw new Error("restoring a whole project needs confirm=true");
      return result({ ok: true, ...(await getClient().restoreProject(project, version)) });
    },
  );

  server.registerTool(
    "overleaf_compile",
    {
      description:
        "Recompile a project's LaTeX and return the status and parsed log. `badBoxes` lists " +
        "Overfull/Underfull box problems (layout issues such as text sticking into the margin). `errors`/`warnings` " +
        "list problems with file and line (line is 1-based, like the editor — subtract 1 for the " +
        "0-based insert/delete tools); they can be non-empty even when the compile succeeded " +
        "(LaTeX recovers). Set includeLog=true to also return the full raw output.log.",
      inputSchema: {
        project: z.string(),
        draft: z.boolean().optional(),
        stopOnFirstError: z.boolean().optional(),
        includeLog: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true, idempotentHint: false },
    },
    async ({ project, draft, stopOnFirstError, includeLog }) => {
      const r = await getClient().compile(project, { draft, stopOnFirstError });
      return result({
        status: r.status,
        success: r.success,
        errors: r.errors,
        warnings: r.warnings,
        badBoxes: r.badBoxes,
        pdfUrl: r.pdfUrl,
        ...(includeLog ? { log: r.log } : {}),
      });
    },
  );

  return server;
}

/** Run the MCP server over stdio (the transport Claude Code expects). Resolves when the
 * client disconnects (stdin closes), so the process keeps serving until then. */
export async function run(): Promise<void> {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  await new Promise<void>((resolve) => {
    const prev = transport.onclose;
    transport.onclose = () => {
      prev?.();
      resolve();
    };
  });
}
