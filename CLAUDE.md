# CLAUDE.md

Internal documentation for **Claudeleaf** — the single source of truth for how the project
works. (User-facing docs live in `README.md`.)

## What this is

Claudeleaf bridges an Overleaf *account* to an API so Claude — or any agent/tool — can edit
any of the account's projects programmatically through Overleaf's *live* web-editing channel
(not git). Edits appear to collaborators in real time, attributed to the signed-in user. One
instance is account-scoped: it lists every accessible project and edits any of them (by id or
name); each project is backed by its own realtime connection.

TypeScript / Node, delivered as three layers over one core:

- a **TypeScript SDK** (`OverleafClient`, account-scoped; `ProjectSession`, per-project),
- a **CLI** (`claudeleaf`) — thin command wrapper,
- an **MCP server** — thin tool wrapper, for Claude Code.

## Tech stack

- Node.js 20+, TypeScript (ESM, `NodeNext`), built with `tsc` to `dist/`. npm for tooling.
- `ws` — the realtime WebSocket transport.
- global `fetch` (Node) — the Socket.IO handshake and the REST tree/projects endpoints.
- `playwright-core` — drives the user's *installed* Chrome/Edge for the one-time manual login
  (no browser download). Loaded lazily (dynamic `import` in `auth.browserLogin`) so the
  SDK/CLI/MCP stay lightweight — important for `npx`.
- `@modelcontextprotocol/sdk` + `zod` — the MCP server.
- `vitest` — unit + live integration tests. `tsx` — run TS directly (dev / MCP launch).

## Project structure (`src/`, flat)

```
src/
  index.ts        public API: OverleafClient, ProjectSession, Config, Document, errors
  config.ts       account-level Config (no project/credentials); env parsing
  errors.ts       error hierarchy (ClaudeleafError + subclasses)
  util.ts         async helpers: Mutex, Deferred, sleep, withTimeout
  protocol.ts     Socket.IO 0.9 frame encode/decode (pure)
  ot.ts           ShareJS ops, offset<->rowcol, diff, wire encoding, git-blob hash (pure)
  logParser.ts    parse pdfTeX/LaTeX output.log into errors/warnings/bad-boxes (pure)
  trackedChanges.ts  parse ranges.changes; find the suggestions an op would touch (pure)
  document.ts     Document: local mirror of one open doc (text + version + generation)
  types.ts        shared types (Entity, ProjectSummary, ProjectInfo, CompileResult, ...)
  realtime.ts     RealtimeConnection(projectId): WS transport, acks, heartbeat, reconnect
  auth.ts         SessionManager: manual browser login + session cookie cache
  rest.ts         listProjects() + RestClient(projectId) for tree CRUD + compile/output
  session.ts      ProjectSession: one project's realtime connection, tree, edits, compile
  client.ts       OverleafClient: account-scoped; listProjects + per-project delegation
  cli.ts          CLI (login, doctor, projects, doc ops, comments, compile, mcp); the bin
  mcpServer.ts    MCP server exposing the SDK as tools (each takes a project)
test/             vitest unit (no network) + integration/mcp e2e (live, auto-skip)
```

## Architecture & data flow

```
Config (env, all optional) ──> OverleafClient (account)
                                  ├─ SessionManager ──(manual browser login, cached cookie)
                                  ├─ rest.listProjects()  ─ POST /api/project
                                  └─ ProjectSession(projectId)   one per project, cached
                                       ├─ RealtimeConnection(projectId)   Socket.IO 0.9 (ws)
                                       └─ RestClient(projectId)           tree CRUD (fetch)
OverleafClient ──> CLI  and  MCP server   (each op takes a project id/name)
```

- **OverleafClient** is account-scoped. It resolves a project (24-hex id, or unique name via
  `listProjects`), lazily creates and caches a `ProjectSession` per project, and delegates
  document operations to it. All methods are `async`. A session whose connection has
  permanently failed is rebuilt on next access.
- **ProjectSession** owns one project's realtime connection + tree + open documents and all
  editing logic. This is where the reliability/concurrency model lives.
- **SessionManager** returns the cached auth cookie (sync), or throws directing the user to
  `claudeleaf login` — it never automates credentials.

## Authentication (manual)

Overleaf's login is protected by reCAPTCHA (and may use SSO/2FA), so Claudeleaf does not
automate credentials. `claudeleaf login` (→ `SessionManager.login`) drives the user's
*installed* browser via `playwright-core` — `launchPersistentContext` with `channel: "chrome"`,
falling back to `"msedge"`, then any Playwright-managed Chromium, else a clear error. A real
headed browser is what passes Overleaf's invisible reCAPTCHA reliably; using the system browser
also means **no Playwright browser download** (so `npx claudeleaf` stays light). The user signs
in by hand; once `ol-user_id` appears it extracts the session cookie (`overleaf_session2` on
Overleaf.com, `overleaf.sid` on current self-hosted instances, or legacy `sharelatex.sid`) and
caches it (`~/.claudeleaf/session.json`, mode 0600). The lightweight fetch/WebSocket layers
reuse the cookie; the browser is only needed again when it expires.

## Listing projects

`rest.listProjects` scrapes the dashboard CSRF token then calls the dashboard JSON API
`POST /api/project`, returning `{id, name, accessLevel, lastUpdated, owner, archived,
trashed}` per project. Account-level — no project id needed.

## The Overleaf realtime protocol (reverse-engineered)

Overleaf.com uses legacy **Socket.IO 0.9** + **ShareJS** OT over one WebSocket. Verified
against live traffic:

**Handshake.** `GET /socket.io/1/?projectId=<id>&esh=1&ssp=1&t=<ms>` with the session cookie
returns `"<sid>:<heartbeat>:<close>:<transports>"`. Its `Set-Cookie: GCLB=…` is a
load-balancer affinity cookie that **must** be forwarded on the WebSocket, or the server
replies `7:::1+0` ("client not handshaken") and drops the connection.

**WebSocket.** `wss://<host>/socket.io/1/websocket/<sid>?projectId=<id>&esh=1&ssp=1` with
the session cookie, optional `GCLB`, and `Origin`. Frames are
`<type>:<id>:<endpoint>:<data>`:
`1::` connect, `2::` heartbeat (echo it), `5:<id>+::<json>` event-wanting-ack, `5:::<json>`
event, `6:::<id>+<json>` ack, `7` error, `0::` disconnect, `8` noop.

**Joining.** Because `projectId` is in the query, the server auto-sends `joinProjectResponse`
whose `args[0].project` holds the folder tree (`rootFolder[0].{docs,fileRefs,folders}`).
`joinDoc` acks with `[null, <lines>, <version>, …]`.

**Editing.** `applyOtUpdate` with `args=["<docId>",{doc,op,v}]`. `op` is a list of ShareJS
components over the `\n`-joined text: insert `{p,i}`, delete `{p,d}`. The server acks
`6:::<id>`, then:
- **to us (originator):** an op-less `otUpdateApplied {v,doc}` — our *confirmation*;
- **to other clients:** an op-ful `otUpdateApplied {doc,op,v,meta}` to apply.
After an update the version is `v+1`.

**Track changes (review mode).** Adding `meta:{tc:<seed>}` to the `applyOtUpdate` payload
makes the server record the op's components as *tracked changes* (review-mode suggestions)
instead of plain edits — the same mechanism as toggling "Track changes" in the editor, and a
**premium feature** (verified live on a premium account; ops from a non-premium account are
applied as normal edits). The `tc` seed is any id string (we send 18 random hex); the server
appends a 6-digit per-component counter to form each change id (`<seed>000001`, `000002`, …)
and fills in `metadata:{user_id,ts}` from the session — the client sends only the seed. A
tracked **insert** adds the text to the snapshot *and* records an insertion change; a tracked
**delete** removes the text from the snapshot but preserves it in ranges as a deletion change
(struck through until accepted/rejected). Either way the snapshot matches what our
`ot.applyOp` mirror computes, so the confirmation/version/mirror logic is unchanged — the
option only threads `meta` into the one emit. `joinDoc` with `{encodeRanges:true}` returns
the ranges (`{changes,comments}`) among its result args; use them to read tracked changes
back. Exposed as the `EditOptions.trackChanges` flag on every SDK edit method and a
`trackChanges` param on the MCP write tools.

**Comments.** A comment is the *other* half of ranges and takes two calls (verified live —
works on a free account too, unlike track changes). (1) A ShareJS **comment op** component
`{p,c,t}` (position, commented text, thread id) rides `applyOtUpdate` like any op and bumps
the version, but carries **no text change** — `ot.applyOp` skips comment components, so the
mirror is untouched and the op still flows through the normal `submit` path (version +
confirmation). (2) The thread's message text is stored by the chat REST service, **not** the
realtime channel: `POST /project/:id/thread/:threadId/messages {content}` (creates the thread
on first message); `GET /project/:id/threads` returns every thread keyed by id
(`{messages:[{content,user,timestamp}],resolved}`). The client generates the 24-hex thread id;
the server fills author/ts. Read comments back by merging a doc's `ranges.comments` (anchors:
`op.{p,c,t}`) with the threads API (messages). Note the ranges `c`/change text is the realtime
**byte-view** (decode with `ot.decodeWireText`), but REST message `content` is already real
UTF-8 (do not decode). **Resolving/reopening** is HTTP and doc-scoped (verified live):
`POST /project/:id/doc/:docId/thread/:threadId/resolve` or `.../reopen` (cookie + CSRF, empty
body) → 204, and `GET /threads` then reports `resolved: true/false`. The older project-level
`/project/:id/thread/:threadId/resolve` 404s on overleaf.com. `resolveComments`/`reopenComments`
read the doc's comments first and change nothing if any id is not anchored there; threads
already in the wanted state are skipped; one request per thread, so a failure part-way names
the threads already changed. Deleting a thread is not implemented. Exposed as
`addComment`/`listComments`/`resolveComments`/`reopenComments` (SDK),
`overleaf_add_comment`/`overleaf_list_comments`/`overleaf_resolve_comments`/
`overleaf_reopen_comments` (MCP) and `comment`/`comments`/`resolve`/`reopen` (CLI).

**Reading tracked changes and the overwrite guard.** `ranges.changes` entries are
`{id, op:{p,i}|{p,d}, metadata:{user_id,ts}}`: a tracked insertion is snapshot text at
`[p, p+i.length)`, a tracked deletion is text no longer in the snapshot, anchored at the point
`p`; the text is the realtime byte-view (decode it). `trackedChanges.ts` (pure) parses them and
`findConflicts(op, changes)` returns the ones an op would touch, carrying positions through the
op's components. Rules: an insert conflicts strictly inside an insertion or exactly on a
deletion anchor; a delete conflicts when it overlaps an insertion or has a deletion anchor
strictly inside it; edges are allowed so the neighbouring word stays editable (per Overleaf's
change tracker an edge insert shifts or leaves a suggestion and merges only into a tracked
insert of the same user; verified live that direct inserts at both edges of a tracked insertion
leave its text unchanged, with suggestion and edit from one account - a second author not yet
tested); comment ops never conflict. The live compile test skips itself when `main.tex` has
pending suggestions, since its break-and-restore would drop them. `submit` re-joins
the doc before every attempt unless `EditOptions.overwriteTrackedChanges` is set (the mirror
tracks text, not ranges, so earlier ranges may be stale) and throws `TrackedChangeConflictError`
(with `.changes`) before sending. Why: an edit inside a co-author's pending suggestion silently
rewrites or removes it, and Overleaf mails its author that the suggestion was rejected. Only
**other authors'** changes are protected (`foreignChanges`): the signed-in user's id is scraped
from the project page's `ol-user_id` (`RestClient.currentUserId`, alongside the CSRF token; it is
not in `joinProjectResponse`) and changes with that `user_id` pass. Verified live: a tracked
insert inside one's own tracked insertion extends it (same id), a tracked delete inside it just
shrinks it (no deletion change), an untracked insert splits it in two. A change without an
author, or every change when the user id is unknown, stays protected. `listTrackedChanges` names
authors from the project's owner/members. The MCP exposes `overleaf_list_tracked_changes` and an
`overwriteTrackedChanges` param on the seven text-writing tools, described as only for when the
user explicitly said to override a co-author's suggestion; the CLI has `changes` and
`--overwrite-tracked-changes`. Without a path, `listTrackedChanges` walks every doc (each
change carries its `path`).

**Accepting tracked changes** is HTTP, not realtime (verified live):
`POST /project/:id/doc/:docId/changes/accept {change_ids:[...]}` (cookie + CSRF) → 204. The text
and version do not change (an accepted insertion stays, an accepted deletion is already gone);
only the ranges drop the changes, and the server broadcasts `accept-changes [docId, ids]` to
the project, which the mirror can ignore. `acceptTrackedChanges(path, ids)` re-joins first and
accepts nothing if any id is not pending in that doc. MCP: `overleaf_accept_tracked_changes`
(destructive: an accepted suggestion can no longer be rejected; its description limits it to
changes the user explicitly said to accept). CLI: `accept <project> <path> <id>... | --all
[--before ISO-DATE]`. Rejecting is not implemented (the editor does it client-side by
applying the inverse op).

**Hash.** Overleaf's optional ShareJS hash is git-blob SHA-1 (`ot.gitBlobHash`). We **omit
it**: the server treats it as optional, and a mismatch is fatal (`otUpdateError "Invalid
hash"` + disconnect), so omitting it is strictly more reliable.

**Character encoding (important).** ShareJS positions are **codepoint offsets** of the real
text (verified live: inserting after `é`, 1 codepoint, needs `p=2` in "AéB"). JavaScript
string indices are UTF-16 code units, which equal codepoints for BMP characters - and
Overleaf only preserves BMP text - so plain string indexing is correct. The server stores
real text but the transport mangles non-ASCII bytes, so Claudeleaf mirrors the browser: op
text is sent as raw UTF-8 (`JSON.stringify` keeps it literal and `ws` sends it as UTF-8);
incoming text (joinDoc lines, remote op text) arrives as a *byte-view* (each UTF-8 byte as a
Latin-1 code unit) and is decoded with `ot.decodeWireText`
(`Buffer.from(s,'latin1').toString('utf8')`). All BMP text round-trips (accents, CJK, Greek,
symbols); non-BMP/astral characters (emoji) are corrupted by Overleaf's own storage.

**Keepalive / presence.** Reply to `2::` with `2::`; reply to `serverPing` with `clientPong`
(echo args). `clientTracking.updatePosition` advertises the cursor;
`clientTracking.getConnectedUsers` lists collaborators.

**Tree mutations** (create/delete/rename/move) are HTTP: `POST /project/<id>/doc {name,
parent_folder_id}`, `DELETE /project/<id>/{doc|file|folder}/<id>`, `POST .../<type>/<id>
/rename`, `POST .../<type>/<id>/move {folder_id}` (doc, file and folder; verified live) — all need the session cookie and the `ol-csrfToken` from the project HTML.

**Uploading files** (images for `\includegraphics`) is HTTP: `POST /project/<id>/upload?folder_id=<id>`
with `multipart/form-data` (`relativePath=null`, `name`, `type`, `qqfile`) + cookie + CSRF →
`{success, entity_id, entity_type:"file"}`. A same-named file in the folder is replaced.
`ProjectSession.uploadFile` takes a local path or a Buffer, allows png/jpg/gif/svg/pdf/eps up to
50 MB, and registers the file in the local tree. For a local path the extension is checked on
the source file as well as the uploaded name, so `name` cannot relabel an arbitrary file (e.g. a
private key) as an image. `RestClient.request` sends `FormData` bodies without a `Content-Type`
(fetch adds the boundary).

**Compiling** is HTTP (CSRF + cookie), not realtime. `POST /project/<id>/compile?auto_compile=true`
with body `{rootDoc_id, draft, check:"silent", incrementalCompilesEnabled, stopOnFirstError}`
→ `{status, outputFiles:[{path,type,build,url}], clsiServerId, ...}`. `status` is
`success`/`failure`/`timedout`/`error`/... — but note **LaTeX recovers and still emits a PDF
on most errors, so `status` is `success` even when the document has errors**; the errors must
be read from the log. `rootDoc_id` is effectively ignored (Overleaf compiles the project's
configured root), so we send `null`. Each output file's `url` is server-relative and needs
`?clsiserverid=<clsiServerId>` appended (sticky routing to the compile server that holds the
build) — without it the fetch 404s. `output.log` is the pdfTeX log; `output.pdf` is the PDF.
`logParser.ts` parses the log the way Overleaf's editor does: errors are `! ...` blocks (the
following `l.<n> <src>` pins the source line), warnings are `LaTeX/Package/Class ... Warning:`
(may wrap; `on input line <n>` gives the line), and bad boxes are `Overfull/Underfull`. Files
are attributed best-effort from the log's `(filename ... )` nesting. `ProjectSession.compile`
returns `{status, success, errors, warnings, badBoxes, log, outputFiles, pdfUrl}`. Overleaf answers
`too-recently-compiled` (no files, no log) to a compile that follows another too closely; `compile`
waits and retries rather than reporting that as a clean build.

## Compile settings, build outputs and seeing the PDF

`POST /project/<id>/settings {compiler?, rootDocId?, imageName?}` changes how a project compiles
(verified live; an unknown compiler is a 500, so `COMPILERS` is validated client-side). The server
echoes `compilerUpdated` / `rootDocUpdated` / `imageNameUpdated`, which keep `projectInfo()` right
(`rootDoc` is the main file's path). `ProjectSession.fetchBuildOutput(name)` compiles and returns
one build file as bytes. `overleaf_download_output` saves it via `src/files.ts` (confined to the
download dir, no overwrite without `overwrite`). `overleaf_render_pdf` rasterises pages with
`src/render.ts` (`mupdf`, WASM, an *optional* dependency imported lazily - a clear error if absent)
and returns them as MCP `image` content so the agent can inspect layout; at most 6 pages per call.

## Session validation (what "expired" means)

`auth.checkSession` asks the dashboard and answers `valid`, `invalid` (a redirect to login, 401/403 or a
login page: Overleaf really rejected the cookies) or `unavailable` (429, 5xx, timeout, network error:
retried with back-off, honouring `Retry-After`, then reported as *unavailable*). `SessionManager.ensureValid`
raises `AuthError` only for `invalid` and `ConnectionError` for `unavailable` - a burst of requests used to be
reported as "session expired" because anything but a 200 counted as invalid. A successful check is trusted
for 60 s (`ensureValid(true)` forces one). `listProjects` goes through the account client, which caches the
CSRF token instead of scraping the dashboard on every call, and retries 429/5xx like every other request.

## CLI

`cli.ts` is the entry point (`login`, `doctor`, `mcp`, `help`) and delegates everything else to the command table in
`cliCommands.ts`: one `{usage, summary, examples?, account?, run(ctx)}` entry per command. Help is generated from the
table and `CATEGORIES` (every command must be filed under exactly one category - a test enforces it): bare
`claudeleaf` / `--help` print a short overview of the categories, `help <category>` lists its commands,
`<command> --help` shows usage + examples, `help all` lists everything, and a mistyped command gets a short error
with a "did you mean". A name that is both a category and a command (`projects`, `tags`, `compile`, `history`)
shows the category for `help <name>` and the command for `<name> --help`. Handlers only call the `OverleafClient` SDK and print through an `Io`
(`log`/`raw`/`stdin`), which is what `test/cli.test.ts` drives with a recording fake client. Rules: `account`
commands take no leading project; value flags are listed in `VALUE_FLAGS` (any other `--flag` is a boolean);
structured output has `--json`; writes take `--expected-version`; line/column/offset are 0-based; files are only
written under the download dir; destructive operations need an explicit opt-in (`rmdir --recursive`,
`project-delete <project> <exact-name>`, `restore-project ... --yes`). Existing output formats (`cat`, `ls`, `search`,
`compile` and its exit code 2) are unchanged. When you add an SDK capability, add its command to the table, file it
under a category, and add its name to the coverage test.

## History and labels

All endpoints are `GET|POST|DELETE /project/<id>/...` and were verified live. `GET .../updates?min_count=&before=`
returns *every* entry (min_count is effectively ignored), newest first, each `{fromV, toV, meta{users,start_ts,
end_ts,origin}, pathnames, project_ops[{add|remove|rename}], labels}`; `before=V` keeps entries with `toV <= V`, so
`history()` limits/pages client-side (`nextBefore` = the page's last `fromV`, none once it would reach 0) and filters
by `path`. Version numbers are *history* versions (not ShareJS doc versions). `GET .../diff?pathname&from&to` gives
`{diff:[{u|i|d, meta}]}`; **`from == to` returns the whole file**, which is how `fileAtVersion` reads old text
(`/version/<v>/<path>` is a 404). `GET .../filetree/diff?from&to` lists changed files. Labels: `GET|POST
.../labels {comment, version}`, `DELETE .../labels/<id>`. `POST .../restore_file {version, pathname}` never
overwrites: a deleted file returns under its name, an existing one comes back as "name (Restored on ...)". So
`revertFile` (in place) reads the old text and calls `setText` (with the usual `expectedVersion` lock).
`POST .../revert-project {version}` restores the whole project as a *new* history entry (`origin.kind =
project-restore`), hence undoable; `restoreProject` first labels the head ("Before restoring to version N") and
aborts if that label cannot be made; the MCP tool also demands `confirm=true`. Diff chunks shorten long unchanged
stretches (`context`, `history.toChunks`). Mapping lives in `src/history.ts` (pure).

## Projects and tags (account level)

`OverleafClient` owns an `AccountRestClient` (`rest.ts`) next to the per-project `RestClient`; both extend an
internal `HttpClient` (cookie + CSRF + retry), the account one scraping its CSRF token from the dashboard.
Endpoints (all verified live): `POST /project/new {projectName, template}`, `POST /project/<id>/clone
{projectName, tags:[{id}]}` (tags must be `{id}` objects), `.../rename {newProjectName}`, `POST|DELETE
.../archive`, `POST|DELETE .../trash`, `DELETE /project/<id>` (permanent; works without trashing first),
`GET /tag`, `POST /tag {name,color}`, `POST /tag/<id>/rename`, `DELETE /tag/<id>`, `POST|DELETE
/tag/<tagId>/project/<projectId>`. Projects carry no tag info: `GET /tag` returns each tag's `project_ids`,
which `listProjectsWithTags` joins in. Tags and projects are referenced by name or id (`resolveTag`
lists the available tags when nothing matches). Every mutation drops the cached project list. Safeguards:
`deleteProject` needs `confirmName` equal to the exact name and the `owner` access level (a collaborator
"deleting" would only be leaving), and closes the project's open session; `trash`/`archive` are the
reversible alternatives. `overleaf_delete_tag` removes only the label.

## Searching

`overleaf_search` searches one document; `overleaf_search_project` searches all of them (optionally
`glob`-scoped, with `context` lines and a `maxMatches` cap that sets `truncated`). Both use `searchText.ts`
(pure): literal by default or a JS regex (`regex`, matching within lines via the `m` flag), `caseSensitive`
default true, non-overlapping, empty regex matches skipped. Project search reads each doc **through the
realtime channel** (`readDocument`, 6 in flight via `util.mapLimit`) rather than downloading the zip: the
text is current - an edit made a moment ago is found - and images/PDFs are never fetched. Positions are
0-based, like the edit and `read_lines` tools. Unreadable docs are listed in `errors`, not fatal.

## Uploading and downloading files

`POST /project/<id>/upload?folder_id=<id>` (multipart: `relativePath="null"`, `name`, `type`, `qqfile`;
verified live) stores editable text as a *doc* and everything else as a *file*, answering
`{success, entity_id, entity_type}`. A same-named upload **replaces** the entry server-side, so
`uploadFile` refuses unless `overwrite` (and refuses a name that is a folder); on replacement it drops the
old entity / stale doc mirror. Binary files are read with `GET /project/<id>/file/<file_id>`, docs through
the realtime channel, the whole project with `GET /project/<id>/download/zip`. Uploads may read **any**
local path (`files.readLocalFile`, 50 MB cap): the user approves the tool call, so no directory allow-list.
Downloads are still confined to the download dir (see above).

## Folders & the local tree

`ProjectSession` keeps two views of the file tree: `entities` (docs/files with full paths) and the
`project.rootFolder` folder tree (only the folder structure is maintained). Structural changes reach
both from the REST call *and* the realtime event, so every mutation is idempotent:
`applyEntityMove` (doc/file/folder; a folder move re-paths everything inside it via `repath`),
`applyFolderRemoval` (a deleted folder arrives as ONE `removeEntity` for the whole subtree, so the
subtree is dropped locally) and registration of new docs (deduplicated by id - `createDocument` and
`reciveNewDoc` used to add each new doc twice). Folders are resolved strictly by path/id
(`resolveFolder`; a bare name only if unique), `moveEntity` refuses cycles and name collisions, and
`deleteFolder` needs `recursive` for a non-empty folder (it reports the document/file/subfolder counts).
Moving files does not rewrite `\input`/`\includegraphics` paths in the sources.

## Reliability & concurrency model (in `ProjectSession`)

Node is single-threaded and event-driven, so the Python version's three threads
(reader/heartbeat/inbox-worker) collapse into the event loop. There are no locks on shared
state; instead:

- **Acks are Promises.** `emit` registers a `Deferred` keyed by message id; the `ws` `message`
  handler resolves it. Heartbeats are a `setInterval`.
- **Edits are serialized per document** with an async `Mutex`. The op-builder closure is
  re-run against the freshly-synced text on each attempt, so an edit recovers across a
  reconnect. Remote ops and resyncs run through the same per-doc mutex (queued behind any
  in-flight edit); confirmations are resolved directly in the event handler.
- **A fresh connection re-joins the project but not the docs.** Each Document records the
  connection generation it was joined on; an edit (or read) re-joins the doc if the
  generation changed. `joinDoc` is retried with backoff to ride out Overleaf's
  `joinLeaveEpoch mismatch` right after a reconnect.
- **Edits are confirmed, not just sent.** `submit` awaits the op-less `otUpdateApplied` (a
  `Deferred` resolved by the handler) before accepting the edit — no silent loss.
- **At-most-once on drops.** A frame never transmitted throws `NotTransmittedError` (safe to
  re-join + rebuild + resend). A frame that was sent but whose confirmation is lost/dropped is
  ambiguous: re-sync and throw `EditConflictError` rather than risk a duplicate.
- **Optimistic locking (`expectedVersion`).** Every write takes an optional `expectedVersion`
  (last argument in the SDK, an input field on the MCP tools). `submit` compares it with the
  document's ShareJS version after the doc is (re)joined and, on mismatch, throws
  `EditConflictError` *before sending anything* - so an agent can read (`overleaf_read_document` /
  `overleaf_read_lines` return `version`), edit, and be refused if a collaborator touched the file
  in between. Each write returns the new `version` to chain the next edit on. `overleaf_replace_text`
  reads the version right after the edit (not atomic with it, so a racing remote op can only make the
  next locked edit conflict, never slip through). Omitted = unconditional, as before.
- **Single-flight reconnect** prevents overlapping reconnect loops; `RealtimeConnection`
  re-runs the handshake (refreshing auth) and invokes `onReconnect` to re-join open docs.

## Design decisions

- **Protocol, not browser, at runtime.** Browser automation of CodeMirror is fragile and
  slow; the realtime protocol *is* the channel collaborators see. The browser is confined to
  the one-time manual login.
- **Account-scoped, project-per-operation.** A single instance lists and edits all projects.
- **Manual login, no stored credentials.** Sidesteps reCAPTCHA/SSO/2FA.
- **Zero required config.** Everything defaults; optional env vars only for advanced use.
- **Omit the ShareJS hash** (see above) — turns a fragile, fatal check into a non-issue.
- **MCP server stays minimal** — every tool is a one-line wrapper; the server stays alive
  until the client disconnects (stdin close), then exits. Each tool carries MCP
  `annotations`. `readOnlyHint` is `true` for the reads (`list_projects`, `project_info`,
  `list_documents`, `read_document`, `read_lines`, `outline`, `search`, `search_project`, `connected_users`, `list_comments`,
  `list_tracked_changes`, `compile`)
  and `false` for the writes. `compile` is read-only (it never mutates project content) but
  also `idempotentHint: false`, since each call kicks off a fresh build. The writes set
  `destructiveHint` explicitly (it would otherwise default to `true` whenever `readOnlyHint`
  is `false`): `true` for overwrite/remove tools (`replace_text`, `replace_range`,
  `delete_range`, `delete_lines`, `set_document`, `delete_document`, `delete_folder`, `accept_tracked_changes`
  — an accepted suggestion can no longer be rejected — and `upload_file`, which replaces a
  same-named file), `false` for the purely additive ones (`insert_text`,
  `append_text`, `create_document`, `create_folder`, `move`, `set_compile_settings`, `download_file`, `download_project`, `add_comment` — which only annotates, leaving the text
  unchanged — `resolve_comments`/`reopen_comments` (reversible, also `idempotentHint: true`) and `rename_document`, which changes a name, losing no content). The seven write
  tools that change document text also take an optional `trackChanges` to submit as a
  review-mode suggestion.

## Configuration (optional environment variables)

No configuration is required. Overrides (mainly for self-hosted / tuning):

- `OVERLEAF_BASE_URL` — Overleaf instance base URL (default `https://www.overleaf.com`).
- `OVERLEAF_USER_AGENT` — User-Agent for the handshake/WebSocket.
- `CLAUDELEAF_HOME` — state dir (session + browser profile); default `~/.claudeleaf`.
- `CLAUDELEAF_SESSION_PATH`, `CLAUDELEAF_BROWSER_PROFILE` — override those paths.
- `CLAUDELEAF_LOGIN_TIMEOUT`, `CLAUDELEAF_CONNECT_TIMEOUT`, `CLAUDELEAF_REQUEST_TIMEOUT`,
  `CLAUDELEAF_COMPILE_TIMEOUT` (compiling can be slow; default 180), `CLAUDELEAF_HEARTBEAT_INTERVAL`
  — timeouts in seconds.
- `CLAUDELEAF_DOWNLOAD_DIR` — the only place `overleaf_download_output` may write (default
  `~/.claudeleaf/downloads`); `saveAs` is relative to it and `..`/absolute paths are refused.
- `OVERLEAF_TEST_PROJECT` — project id/name the live tests operate on (default: the dev
  project).

## Public SDK surface

`OverleafClient` (account): `login()`, `isLoggedIn()`, `listProjects(refresh?)`,
`project(idOrName)` → `ProjectSession`. All document methods take a `project` (id or name) as
the first argument and are `async`: `projectInfo`, `listDocuments`, `readDocument`, `getLines`,
`documentVersion`, `search`, `insertAt`, `insert`, `append`, `deleteRange`, `replaceRange`,
`replaceText`, `setText`, `deleteLines`, `readLines`, `outline`, `setCompileSettings`, `fetchBuildOutput`, `uploadFile`, `downloadFile`, `downloadProjectZip`, `searchProject`, `listTags`, `listProjectsWithTags`,
`createTag`, `renameTag`, `deleteTag`, `tagProject`, `createProject`, `copyProject`, `renameProject`, `setArchived`,
`setTrashed`, `deleteProject`, `history`, `fileAtVersion`, `diffFile`, `changedFiles`, `listLabels`, `createLabel`,
`deleteLabel`, `restoreFile`, `revertFile`, `restoreProject`, `listFolders`, `moveEntity`, `deleteFolder`, `setCursor`, `getConnectedUsers`, `listTrackedChanges`, `acceptTrackedChanges`, `resolveComments`, `reopenComments`, `createDocument`,
`createFolder`, `deleteDocument`, `renameDocument`, `resync`, `compile`. `ProjectSession`
exposes the same methods without the leading `project` argument. Every edit method takes an
optional trailing `EditOptions` (`{trackChanges?}`) — set `trackChanges` to submit the edit as
a review-mode tracked change (see the track-changes note above). Comments add `addComment`
(anchor a comment to a `[start,end)` span) and `listComments` (a doc's comments merged with
their thread messages). Both features reach all three layers: the CLI exposes
`--track-changes` on the editing commands (`append`, `insert`, `replace`, `set`) plus the
`comment` / `comments` commands, and the MCP exposes `trackChanges` on the seven text-writing
tools plus `overleaf_add_comment` / `overleaf_list_comments`. Paths resolve by full path,
then id, then unique basename; `line`/`column` are 0-based and offsets are character indices
into the `\n`-joined text — **except** compile-log line numbers (`CompileResult.errors`/
`warnings[].line`), which are 1-based (LaTeX/editor convention). The MCP tools (`overleaf_*`,
each takes `project`) wrap the most common
operations — a curated subset of the SDK (e.g. `getLines`, `documentVersion`, `insertAt`,
`setCursor`, `resync` have no dedicated tool); `overleaf_compile` triggers a
recompile and returns the status + parsed errors/warnings/bad boxes (and the raw log on request).
`overleaf_read_document` returns `{path, version, totalLines, text}` (JSON, not bare text).
`overleaf_read_lines` reads a 0-based inclusive line range (with version and total line count) and
`overleaf_outline` lists `\section`-style headings with the line range of each section (`src/outline.ts`).

## Testing

`npm test` (vitest) runs **unit** tests (protocol/ot/document/config/edit-logic via a fake
realtime, the LaTeX-log parser, plus project resolution) with no network. **Integration** +
**MCP e2e** tests are in the same suite and auto-skip unless a cached session is valid (checked
at load time). To run them: `claudeleaf login` once, then `npm test` (override the target
project with `OVERLEAF_TEST_PROJECT`). They pick a writable project, operate on a dedicated
scratch document, and cover list-projects, project resolution by name, every edit op, BMP
unicode, create/delete, presence, transparent reconnect, remote-op propagation, compile (and
error detection by briefly breaking + restoring `main.tex`), and a full MCP-over-stdio round
trip. The MCP e2e test launches the server via `node --import tsx src/cli.ts mcp`.

## Publishing & CI

The package is distributed on npm so users can run it with `npx claudeleaf <cmd>` (and add the
MCP server with `npx -y claudeleaf mcp`) without cloning. What makes that work:

- `bin` → `dist/cli.js` (shebang preserved), `main`/`types`/`exports` → `dist/`, and
  `files: ["dist"]` so the published tarball ships only the compiled output. `prepublishOnly`
  runs `npm run build`, so `dist/` is always fresh on publish.
- `.github/workflows/publish.yml` — on push to `main` (or manual dispatch) it runs
  `npm ci && npm run build && npm test`, then publishes to two registries, each **only if
  `package.json`'s version is not already there**. So a commit that bumps the version
  (`npm version patch`) releases it; any other commit is a no-op.
  - **npm** (`claudeleaf`, the install source) via **trusted publishing** (OIDC) — no token
    secret: the job's `id-token: write` permission lets npm trade the GitHub identity token for
    a short-lived publish credential. Needs the trusted publisher configured on npmjs.com (repo
    `lonetis/claudeleaf`, workflow `publish.yml`), npm ≥ 11.5.1 (hence Node 24), and
    `package.json`'s `repository.url` matching the GitHub repo — npm attaches a provenance
    attestation and rejects the publish on a mismatch.
  - **GitHub Packages** (`@lonetis/claudeleaf`) — after the npm job, the same build is renamed
    to the owner scope GitHub Packages requires and published with `GITHUB_TOKEN`
    (`packages: write`); the `repository` field links it to the repo. Installing from GitHub
    Packages needs auth even for public packages, so npm stays the documented install source.
- `.github/workflows/ci.yml` — typecheck + build + test on PRs and non-`main` pushes.
- In CI the live integration/MCP tests auto-skip (no cached session → no network), so `npm test`
  runs the unit suite only.

## Development notes

- `npm run build` compiles to `dist/` (the `bin` is `dist/cli.js`, shebang preserved).
  `npm run claudeleaf -- <args>` runs the CLI from source via `tsx`.
- Source uses NodeNext ESM, so intra-package imports carry `.js` extensions
  (`import { Config } from "./config.js"`) even though the files are `.ts`.
- The custom `ConnectionError`/`TimeoutError` in `errors.ts` are Claudeleaf classes (Node has
  no such globals); catch them via the package exports.
