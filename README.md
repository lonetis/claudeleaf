# Claudeleaf

Bring Claude (and any agent) into Overleaf. Claudeleaf is a reliable TypeScript bridge that drives the Overleaf web editor in real time — listing your projects, opening documents, reading them, and inserting/changing/deleting text — exactly as if a person were typing, so collaborators see the edits live. It ships as an SDK, a CLI, and an MCP server for Claude Code. One signed-in instance can work across **all** of your projects.

## Features

- **Real editing, not git.** Edits go through Overleaf's live collaboration channel (ShareJS over Socket.IO), so they appear instantly to everyone in the project, attributed to your user.
- **All your projects, one instance.** List every project you can access and edit any of them by id or name — no project configured up front.
- **Full document control** — list documents, read text, insert at a position or line/column, replace ranges or literal text, delete ranges or lines, replace a whole document, and create/delete/rename files.
- **Compile & error logs** — trigger a LaTeX recompile and get back the status plus the parsed errors, warnings and bad boxes (with file and line), or the full raw log. Change the compiler and main file, download the PDF or log, and **render pages to images** so an agent can inspect the layout.
- **Safe concurrent editing** — read a document's version, then pass it as `expectedVersion` to a write; the edit is refused if a collaborator changed the file in between.
- **Review mode (track changes).** Submit any edit as a tracked change (a suggestion) with `trackChanges` instead of a direct edit, so a human accepts or rejects it in Overleaf. Requires track changes on the project (a premium feature).
- **Comments.** Anchor a comment to a span of text (like selecting text and commenting in the editor), list a document's comments with their threads, and resolve or reopen threads by id (`claudeleaf resolve|reopen <project> <path> <threadId>...`; MCP `overleaf_resolve_comments` / `overleaf_reopen_comments`).
- **Collaborators' suggestions are protected.** List a document's pending tracked changes with their authors (`claudeleaf tracked-changes <project> <path>`, `overleaf_list_tracked_changes`). Any edit that would change text inside a co-author's pending suggestion is refused before it is sent, instead of silently rewriting it (which Overleaf reports to the author as a rejected suggestion). Your own suggestions stay editable: editing inside one extends or shrinks it, as in the Overleaf editor. Override with `overwriteTrackedChanges` (SDK, MCP) / `--overwrite-tracked-changes` (CLI); the MCP tools tell an agent to use it only when the user explicitly asked to override a co-author's suggestion.
- **Accept suggestions.** Accept pending tracked changes by id, like the review panel's Accept (`claudeleaf accept <project> <path> <id>...`, `--all`, `--before 2026-10-15`; MCP `overleaf_accept_tracked_changes`). `tracked-changes` without a path lists the whole project.
- **Structure and files** — create, move and delete folders; read a line range or a section (`outline`); upload and download files of any type, or the whole project as a zip.
- **Search** — find text in one document or across the whole project (literal or regex, glob-scoped, with context).
- **History** — browse the project history, diff and read old versions, manage labels, and restore a file or the whole project (always undoable).
- **Projects and tags** — create, copy, rename, archive, trash and delete projects, and manage tags (list, create, rename, delete, file a project under one).
- **Reliable by design** — automatic reconnect with document re-join, per-document edit serialization, and server-confirmed edits (no silent loss).
- **Zero config, easy sign-in.** No credentials stored and nothing to configure: run `claudeleaf login` once, sign in by hand in the browser that opens (handles reCAPTCHA / SSO / 2FA), and the session is cached.
- **Three ways to use it** — a TypeScript SDK, a CLI, and an MCP server so Claude Code can work on your projects autonomously.
- **Self-hosting friendly** — point it at any Overleaf instance with one environment variable.

## Getting Started

You don't need to clone or install anything — just [Node.js](https://nodejs.org/) 20+ (which
provides `npx`). Sign in once, then run any command:

```bash
npx claudeleaf login       # opens your browser; sign in by hand (handles reCAPTCHA/SSO/2FA)
npx claudeleaf doctor      # checks the session and lists your projects
```

`login` drives your installed **Google Chrome** (or Microsoft Edge); no browser download is
needed. The session is cached under `~/.claudeleaf`, so every later command reuses it.

> **Recommended: sign in as a dedicated bot account.** Every edit is attributed to whoever is
> signed in, so create a separate Overleaf account for the agent, invite it into your project
> as a collaborator (**Share → Can edit**), and run `claudeleaf login` as that account. Then
> every change the bot makes shows up under the bot's name in Overleaf's history — transparent,
> easy to review or revert, and clearly distinct from your own edits.

> Tip: `npx claudeleaf@latest …` always fetches the newest release. To avoid the per-run
> fetch, install it once with `npm install -g claudeleaf` and then just run `claudeleaf …`.

### Use the CLI

Every document command takes a project (id or name) followed by the document path:

```bash
npx claudeleaf projects                               # list all your projects
npx claudeleaf ls "My Paper"                          # list documents
npx claudeleaf cat "My Paper" main.tex                # print a document
npx claudeleaf append "My Paper" main.tex "\\section{New}"
npx claudeleaf replace "My Paper" main.tex "foo" "bar"
npx claudeleaf search "My Paper" main.tex "\\section"
npx claudeleaf compile "My Paper"                     # recompile; print errors/warnings
npx claudeleaf compile "My Paper" --warnings --log    # also show warnings + the raw log
npx claudeleaf compile "My Paper" --bad-boxes         # also list Overfull/Underfull boxes
```

More commands. `claudeleaf` on its own prints a short overview; `claudeleaf help <category>` lists the commands
of one category (`session`, `projects`, `tags`, `read`, `edit`, `files`, `compile`, `history`), `claudeleaf <command> --help`
gives details and examples, and `claudeleaf help all` lists everything. Line, column and offset values
are 0-based, and anything written to disk goes under the download directory
(`CLAUDELEAF_DOWNLOAD_DIR`, default `~/.claudeleaf/downloads`):

```bash
# read and edit
npx claudeleaf cat "My Paper" main.tex --json         # text + version + line count
npx claudeleaf outline "My Paper" main.tex            # headings with their line ranges
npx claudeleaf read-lines "My Paper" main.tex 10 40   # just lines 10..40
npx claudeleaf grep "My Paper" "TODO" --glob "*.tex" --context 1
npx claudeleaf replace "My Paper" main.tex foo bar --expected-version 12   # refused if the file moved on

# structure and files
npx claudeleaf mkdir "My Paper" figures
npx claudeleaf mv "My Paper" plot.png figures
npx claudeleaf rmdir "My Paper" old --recursive
npx claudeleaf upload "My Paper" ./plot.png --folder figures
npx claudeleaf download-file "My Paper" figures/plot.png
npx claudeleaf download-project "My Paper"

# compile and look at the result
npx claudeleaf settings "My Paper" --compiler xelatex --root-doc main.tex
npx claudeleaf download "My Paper"                    # output.pdf (or --file output.log)
npx claudeleaf render "My Paper" --pages 1-3          # PDF pages as PNGs

# history
npx claudeleaf history "My Paper" --limit 10
npx claudeleaf diff "My Paper" main.tex 120 135
npx claudeleaf label "My Paper" "submitted version"
npx claudeleaf revert-file "My Paper" main.tex 120    # text as of version 120, in place
npx claudeleaf restore-project "My Paper" 120 --yes   # whole project; labels the current state first

# projects and tags
npx claudeleaf projects --tag Thesis
npx claudeleaf tag-create Thesis --color "#1a2b3c"
npx claudeleaf tag "My Paper" Thesis
npx claudeleaf project-copy "My Paper" "My Paper v2" --tags Thesis
npx claudeleaf archive "My Paper"                     # --undo to bring it back
npx claudeleaf project-delete "My Paper" "My Paper"   # permanent: repeat the exact name
```

Suggest an edit instead of making it, and comment on a span of text:

```bash
# review mode: a tracked change for a human to accept or reject
npx claudeleaf replace "My Paper" main.tex "foo" "bar" --track-changes

# comment on the [start, end) character span (use `search` to find offsets)
npx claudeleaf search "My Paper" main.tex "Introduction"   # -> offset 772
npx claudeleaf comment "My Paper" main.tex 772 784 "Should this be shorter?"
npx claudeleaf comments "My Paper" main.tex                # list comments + threads (with thread ids)
npx claudeleaf resolve "My Paper" main.tex <threadId>      # resolve a thread (reopen undoes it)
```

### Use it with Claude Code (MCP)

Register the MCP server (no clone needed), then ask Claude to work on any of your projects:

```bash
claude mcp add claudeleaf -- npx -y claudeleaf mcp
```

The tools reuse the session from `claudeleaf login` (they won't pop a browser). Claude can
`overleaf_list_projects`, then read, search, edit, compile (and look at the PDF), browse history and manage
folders, files, projects and tags in any project by id or name. Writes accept `expectedVersion` so Claude
never overwrites a collaborator's concurrent change.

It can also work in **review mode** rather than editing directly — the seven tools that write
document text (`insert_text`, `append_text`, `replace_text`, `replace_range`, `delete_range`,
`delete_lines`, `set_document`) take `trackChanges: true` to leave a tracked suggestion — and
comment on the text with `overleaf_add_comment` / `overleaf_list_comments` (and close threads with
`overleaf_resolve_comments` / `overleaf_reopen_comments`). For example:

> "Read main.tex, then suggest a tighter abstract as tracked changes and leave a comment on
> the title explaining why."

### Use the SDK

```bash
npm install claudeleaf
```

```ts
import { OverleafClient } from "claudeleaf";

const client = new OverleafClient(); // account-scoped; uses the cached session
for (const p of await client.listProjects()) {
  console.log(p.id, p.name);
}
await client.append("My Paper", "main.tex", "\n% added by an agent\n");
await client.replaceText("My Paper", "main.tex", "Your Paper", "Our Paper");

// review mode: submit as a tracked change for a human to accept or reject
await client.replaceText("My Paper", "main.tex", "utilise", "use", 0, { trackChanges: true });

// comment on a span of text, then read the document's comments back
const comment = await client.addComment("My Paper", "main.tex", 772, 784, "Should this be shorter?");
for (const c of await client.listComments("My Paper", "main.tex")) {
  console.log(c.line, c.text, c.messages.map((m) => m.content));
}
await client.resolveComments("My Paper", "main.tex", [comment.threadId]); // reopenComments undoes it

const compile = await client.compile("My Paper");
console.log(compile.status, compile.errors); // errors carry { message, file, line }
```

### Develop locally

```bash
git clone <this repo> && cd claudeleaf
npm install
npm run claudeleaf -- login   # run the CLI from source via tsx
npm test                      # unit tests (live tests auto-skip without a session)
npm run build                 # compile to dist/
```

## Notes

- Claudeleaf edits the live document. Use Overleaf's history to review or revert changes — or
  make the edit a suggestion in the first place with `--track-changes` / `trackChanges`.
- Track changes is an Overleaf **premium** feature. On a project without it the edit still
  applies, just as a normal edit rather than a suggestion. Comments work on any project.
- Comment threads can be created, listed, resolved and reopened, but not deleted.
- The cached session is a credential; it lives under `~/.claudeleaf` with restrictive permissions.
