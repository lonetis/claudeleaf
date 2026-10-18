/**
 * The CLI's command table: argument parsing, usage text and one handler per command. Handlers
 * only call the SDK ({@link OverleafClient}) and print, so they can be tested with a fake client.
 * Line/column/offset values are 0-based throughout, like the SDK and the MCP tools.
 */

import path from "node:path";

import type { OverleafClient } from "./client.js";
import type { Config } from "./config.js";
import { ClaudeleafError } from "./errors.js";
import { readLocalFile, saveDownload } from "./files.js";
import { parsePageSpec, renderPdfPages } from "./render.js";
import type { EditOptions } from "./session.js";
import type { HistoryUpdate, LogEntry } from "./types.js";
import { COMPILERS } from "./types.js";

/** Flags that take a value (`--count 3` / `--count=3`); every other `--flag` is a boolean. */
const VALUE_FLAGS = new Set([
  "count", "expected-version", "limit", "before", "path", "glob", "context", "max", "folder", "name",
  "compiler", "root-doc", "image", "pages", "dpi", "out", "file", "save-as", "template", "tags", "tag",
  "color", "version",
]);

export interface Parsed {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

export function parseArgs(args: string[]): Parsed {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      // End of options: everything after is a positional (e.g. text starting with "--").
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const name = a.slice(2);
        if (VALUE_FLAGS.has(name) && args[i + 1] !== undefined) {
          flags[name] = args[++i];
        } else {
          flags[name] = true;
        }
      }
    } else {
      positionals.push(a);
    }
  }
  return { positionals, flags };
}

/** Where a command writes; tests capture it. */
export interface Io {
  log(line: string): void;
  /** Write text exactly as given (no newline added). */
  raw(text: string): void;
  stdin(): Promise<string>;
}

interface Ctx {
  client: OverleafClient;
  config: Config;
  /** The project (id or name) for project commands; "" for account commands. */
  project: string;
  /** Positionals after the project (or all of them for account commands). */
  args: string[];
  flags: Parsed["flags"];
  io: Io;
}

interface Command {
  usage: string;
  summary: string;
  /** Shown by `claudeleaf <command> --help`. */
  examples?: string[];
  /** Works on the account rather than on one project (no leading <project>). */
  account?: boolean;
  run(c: Ctx): Promise<number | void>;
}

// -- helpers ------------------------------------------------------------
function arg(c: Ctx, i: number, what: string): string {
  const v = c.args[i];
  if (v === undefined) throw new ClaudeleafError(`missing <${what}>`);
  return v;
}

function int(value: string, what: string): number {
  const n = Number(value);
  if (!Number.isInteger(n)) throw new ClaudeleafError(`${what} must be a whole number (got ${JSON.stringify(value)})`);
  return n;
}

function flagInt(c: Ctx, name: string): number | undefined {
  const v = c.flags[name];
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new ClaudeleafError(`--${name} needs a value`);
  return int(v, `--${name}`);
}

function flagStr(c: Ctx, name: string): string | undefined {
  const v = c.flags[name];
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new ClaudeleafError(`--${name} needs a value`);
  return v;
}

const expectedVersion = (c: Ctx): number | undefined => flagInt(c, "expected-version");
const editOptions = (c: Ctx): EditOptions => ({
  expectedVersion: expectedVersion(c),
  trackChanges: Boolean(c.flags["track-changes"]),
  overwriteTrackedChanges: Boolean(c.flags["overwrite-tracked-changes"]),
});
const json = (c: Ctx, value: unknown): void => c.io.log(JSON.stringify(value, null, 2));

/** `a/b/c` -> parent `a/b`, name `c` (parent undefined for a top-level name). */
function splitPath(p: string): { parent?: string; name: string } {
  const clean = p.replace(/^\/+|\/+$/g, "");
  const i = clean.lastIndexOf("/");
  return i === -1 ? { name: clean } : { parent: clean.slice(0, i), name: clean.slice(i + 1) };
}

const fmtEntry = (e: Pick<LogEntry, "file" | "line" | "message">): string =>
  `${e.file ?? "?"}:${e.line ?? "?"}: ${e.message}`;

function summarizeUpdate(u: HistoryUpdate): string {
  const parts: string[] = [];
  if (u.edited.length) parts.push(`edited ${u.edited.join(", ")}`);
  if (u.added.length) parts.push(`added ${u.added.join(", ")}`);
  if (u.removed.length) parts.push(`removed ${u.removed.join(", ")}`);
  if (u.renamed.length) parts.push(`renamed ${u.renamed.map((r) => `${r.from} -> ${r.to}`).join(", ")}`);
  if (u.origin) parts.push(`(${u.origin})`);
  if (u.labels.length) parts.push(`[labels: ${u.labels.map((l) => l.comment).join(", ")}]`);
  return parts.join("; ") || "(no file changes)";
}

const COMPILER_LIST = COMPILERS.join(", ");

// -- the table ------------------------------------------------------------
export const COMMANDS: Record<string, Command> = {
  // ---- projects & tags ----
  projects: {
    usage: "projects [--tag T] [--json]",
    summary: "list accessible projects (A = archived, T = trashed), optionally only those under a tag",
    examples: ["claudeleaf projects", "claudeleaf projects --tag Thesis", "claudeleaf projects --tag \"Work in progress\" --json"],
    account: true,
    async run(c) {
      const list = await c.client.listProjectsWithTags(flagStr(c, "tag"));
      if (c.flags.json) return void json(c, list);
      for (const p of list) {
        const marks = [p.archived ? "A" : "", p.trashed ? "T" : ""].join("");
        const tags = p.tags?.length ? `  tags: ${p.tags.join(", ")}` : "";
        c.io.log(`${p.id}  ${p.name}  [${p.accessLevel}${marks ? " " + marks : ""}]${tags}`);
      }
    },
  },
  tags: {
    usage: "tags [--json]",
    summary: "list the available tags (id, name, colour, number of projects)",
    account: true,
    async run(c) {
      const tags = (await c.client.listTags()).map(({ projectIds: _ids, ...t }) => t);
      if (c.flags.json) return void json(c, tags);
      for (const t of tags) c.io.log(`${t.id}  ${t.name}  ${t.color ?? "-"}  ${t.projectCount} project(s)`);
    },
  },
  "tag-create": {
    usage: "tag-create <name> [--color #rrggbb]",
    summary: "create a tag",
    account: true,
    async run(c) {
      const t = await c.client.createTag(arg(c, 0, "name"), flagStr(c, "color"));
      c.io.log(`Created tag ${t.name} (${t.id})`);
    },
  },
  "tag-rename": {
    usage: "tag-rename <tag> <new-name>",
    summary: "rename a tag (name or id)",
    account: true,
    async run(c) {
      const t = await c.client.renameTag(arg(c, 0, "tag"), arg(c, 1, "new-name"));
      c.io.log(`Renamed tag to ${t.name}`);
    },
  },
  "tag-delete": {
    usage: "tag-delete <tag>",
    summary: "delete a tag (projects filed under it are untouched)",
    account: true,
    async run(c) {
      c.io.log(`Deleted tag ${(await c.client.deleteTag(arg(c, 0, "tag"))).name}`);
    },
  },
  tag: {
    usage: "tag <project> <tag> [--remove]",
    summary: "file a project under a tag (--remove takes it out)",
    examples: ["claudeleaf tag \"My Paper\" Thesis", "claudeleaf tag \"My Paper\" Thesis --remove"],
    async run(c) {
      const r = await c.client.tagProject(c.project, arg(c, 0, "tag"), Boolean(c.flags.remove));
      c.io.log(`${r.tagged ? "Filed" : "Removed"} ${r.project} ${r.tagged ? "under" : "from"} tag ${r.tag}`);
    },
  },
  "project-create": {
    usage: "project-create <name> [--template example]",
    summary: "create a project (blank, or the example project)",
    account: true,
    async run(c) {
      const template = flagStr(c, "template") ?? "none";
      if (template !== "none" && template !== "example") throw new ClaudeleafError("--template must be none or example");
      const p = await c.client.createProject(arg(c, 0, "name"), template);
      c.io.log(`Created ${p.name} (${p.id})`);
    },
  },
  "project-copy": {
    usage: "project-copy <project> <new-name> [--tags a,b]",
    summary: "copy a project, optionally filing the copy under tags",
    examples: ["claudeleaf project-copy \"My Paper\" \"My Paper v2\" --tags Thesis,Draft"],
    async run(c) {
      const tags = flagStr(c, "tags")?.split(",").map((t) => t.trim()).filter(Boolean);
      const p = await c.client.copyProject(c.project, arg(c, 0, "new-name"), tags);
      c.io.log(`Copied to ${p.name} (${p.id})`);
    },
  },
  "project-rename": {
    usage: "project-rename <project> <new-name>",
    summary: "rename a project",
    async run(c) {
      const p = await c.client.renameProject(c.project, arg(c, 0, "new-name"));
      c.io.log(`Renamed to ${p.name}`);
    },
  },
  archive: {
    usage: "archive <project> [--undo]",
    summary: "archive a project (nothing is deleted); --undo brings it back",
    async run(c) {
      const r = await c.client.setArchived(c.project, !c.flags.undo);
      c.io.log(`${r.id} is ${r.archived ? "archived" : "no longer archived"}`);
    },
  },
  trash: {
    usage: "trash <project> [--undo]",
    summary: "move a project to the trash (recoverable); --undo restores it",
    async run(c) {
      const r = await c.client.setTrashed(c.project, !c.flags.undo);
      c.io.log(`${r.id} is ${r.trashed ? "in the trash" : "restored from the trash"}`);
    },
  },
  "project-delete": {
    usage: "project-delete <project> <exact-name>",
    summary: "PERMANENTLY delete a project; the second argument must be its exact name",
    examples: ["claudeleaf project-delete \"Scratch\" \"Scratch\""],
    async run(c) {
      const r = await c.client.deleteProject(c.project, arg(c, 0, "exact-name"));
      c.io.log(`Deleted ${r.name} (${r.id})`);
    },
  },

  // ---- reading ----
  info: {
    usage: "info <project>",
    summary: "project metadata (compiler, main file, TeX Live image, ...)",
    async run(c) {
      for (const [k, v] of Object.entries(await c.client.projectInfo(c.project))) c.io.log(`${k.padEnd(20)}: ${v}`);
    },
  },
  ls: {
    usage: "ls <project> [--all] [--folders]",
    summary: "list documents (--all includes binary files, --folders also lists folders)",
    async run(c) {
      for (const e of await c.client.listDocuments(c.project, Boolean(c.flags.all))) {
        c.io.log(`${e.type.padEnd(5)} ${e.path}`);
      }
      if (c.flags.folders) for (const f of await c.client.listFolders(c.project)) c.io.log(`${"dir".padEnd(5)} ${f.path}`);
    },
  },
  cat: {
    usage: "cat <project> <path> [--json]",
    summary: "print a document (--json adds its version and line count)",
    async run(c) {
      const p = arg(c, 0, "path");
      if (c.flags.json) {
        const r = await c.client.readLines(c.project, p, 0);
        return void json(c, { path: r.path, version: r.version, totalLines: r.totalLines, text: r.text });
      }
      c.io.raw(await c.client.readDocument(c.project, p));
    },
  },
  "read-lines": {
    usage: "read-lines <project> <path> <start> [end] [--json]",
    summary: "print lines start..end (0-based, inclusive; end defaults to the last line)",
    examples: ["claudeleaf read-lines \"My Paper\" main.tex 10 40", "claudeleaf outline \"My Paper\" main.tex   # find a section's lines first"],
    async run(c) {
      const r = await c.client.readLines(
        c.project,
        arg(c, 0, "path"),
        int(arg(c, 1, "start"), "start"),
        c.args[2] === undefined ? undefined : int(c.args[2], "end"),
      );
      if (c.flags.json) return void json(c, r);
      c.io.log(`# ${r.path} lines ${r.startLine}-${r.endLine} of ${r.totalLines} (version ${r.version})`);
      c.io.log(r.text);
    },
  },
  outline: {
    usage: "outline <project> <path> [--json]",
    summary: "list \\section-style headings with the line range each section spans",
    async run(c) {
      const o = await c.client.outline(c.project, arg(c, 0, "path"));
      if (c.flags.json) return void json(c, o);
      const top = Math.min(...o.map((e) => e.level)); // indent relative to the shallowest heading present
      for (const e of o) c.io.log(`${"  ".repeat(e.level - top)}${e.title}  (${e.command}, lines ${e.startLine}-${e.endLine})`);
    },
  },
  search: {
    usage: "search <project> <path> <query> [--regex] [--ignore-case]",
    summary: "find text in one document",
    async run(c) {
      const hits = await c.client.search(c.project, arg(c, 0, "path"), arg(c, 1, "query"), {
        regex: Boolean(c.flags.regex),
        caseSensitive: !c.flags["ignore-case"],
      });
      for (const hit of hits) c.io.log(`line ${hit.line}, col ${hit.column} (offset ${hit.offset})`);
    },
  },
  grep: {
    usage: "grep <project> <query> [--regex] [--ignore-case] [--glob G] [--context N] [--max N] [--json]",
    summary: "search every document of the project (--glob '*.tex' narrows the files)",
    examples: ["claudeleaf grep \"My Paper\" TODO --glob \"*.tex\" --context 1", "claudeleaf grep \"My Paper\" \"\\\\cite\\{.*\\}\" --regex"],
    async run(c) {
      const r = await c.client.searchProject(c.project, arg(c, 0, "query"), {
        regex: Boolean(c.flags.regex),
        caseSensitive: !c.flags["ignore-case"],
        glob: flagStr(c, "glob"),
        context: flagInt(c, "context"),
        maxMatches: flagInt(c, "max"),
      });
      if (c.flags.json) return void json(c, r);
      for (const f of r.files) {
        for (const m of f.matches) {
          for (const [i, l] of (m.before ?? []).entries()) c.io.log(`${f.path}-${m.line - (m.before!.length - i)}-  ${l}`);
          c.io.log(`${f.path}:${m.line}:${m.column}: ${m.text}`);
          for (const [i, l] of (m.after ?? []).entries()) c.io.log(`${f.path}-${m.line + 1 + i}-  ${l}`);
        }
      }
      c.io.log(`${r.totalMatches} match(es) in ${r.files.length} file(s), ${r.filesSearched} searched${r.truncated ? " (truncated: raise --max)" : ""}`);
      for (const e of r.errors) c.io.log(`warning: could not read ${e.path}: ${e.error}`);
    },
  },

  // ---- editing ----
  append: {
    usage: "append <project> <path> [text|-] [--expected-version N] [--track-changes] [--overwrite-tracked-changes]",
    summary: "append text (- or omitted reads stdin)",
    async run(c) {
      const p = arg(c, 0, "path");
      const text = c.args[1] === undefined || c.args[1] === "-" ? await c.io.stdin() : c.args[1];
      await c.client.append(c.project, p, text, editOptions(c));
      c.io.log(`Appended ${text.length} chars to ${p}`);
    },
  },
  insert: {
    usage: "insert <project> <path> <line> <col> [text|-] [--expected-version N] [--track-changes] [--overwrite-tracked-changes]",
    summary: "insert text at a 0-based line and column",
    async run(c) {
      const p = arg(c, 0, "path");
      const line = int(arg(c, 1, "line"), "line");
      const col = int(arg(c, 2, "col"), "col");
      const text = c.args[3] === undefined || c.args[3] === "-" ? await c.io.stdin() : c.args[3];
      await c.client.insert(c.project, p, line, col, text, editOptions(c));
      c.io.log(`Inserted at ${line}:${col} in ${p}`);
    },
  },
  replace: {
    usage: "replace <project> <path> <old> <new> [--count N] [--expected-version N] [--track-changes] [--overwrite-tracked-changes]",
    summary: "replace literal text (all occurrences unless --count)",
    examples: ["claudeleaf replace \"My Paper\" main.tex colour color --count 2", "claudeleaf replace \"My Paper\" main.tex foo bar --expected-version 12"],
    async run(c) {
      const p = arg(c, 0, "path");
      const n = await c.client.replaceText(c.project, p, arg(c, 1, "old"), arg(c, 2, "new"), flagInt(c, "count") ?? 0, editOptions(c));
      c.io.log(`Replaced ${n} occurrence(s) in ${p}`);
    },
  },
  set: {
    usage: "set <project> <path> [--expected-version N] [--track-changes] [--overwrite-tracked-changes]",
    summary: "replace the whole document with stdin",
    async run(c) {
      const p = arg(c, 0, "path");
      const text = await c.io.stdin();
      await c.client.setText(c.project, p, text, editOptions(c));
      c.io.log(`Set ${p} (${text.length} chars)`);
    },
  },

  // ---- structure & files ----
  mkdir: {
    usage: "mkdir <project> <path>",
    summary: "create a folder (the parent folder must exist)",
    async run(c) {
      const { parent, name } = splitPath(arg(c, 0, "path"));
      await c.client.createFolder(c.project, name, parent);
      c.io.log(`Created folder ${parent ? parent + "/" : ""}${name}`);
    },
  },
  mv: {
    usage: "mv <project> <path> [folder]",
    summary: "move a document, file or folder into a folder (omit for the project root)",
    examples: ["claudeleaf mv \"My Paper\" plot.png figures", "claudeleaf mv \"My Paper\" figures/plot.png     # back to the root"],
    async run(c) {
      const r = await c.client.moveEntity(c.project, arg(c, 0, "path"), c.args[1]);
      c.io.log(`Moved ${r.moved} to ${r.to || "/"}`);
    },
  },
  rmdir: {
    usage: "rmdir <project> <path> [--recursive]",
    summary: "delete a folder (a non-empty one needs --recursive)",
    async run(c) {
      const r = await c.client.deleteFolder(c.project, arg(c, 0, "path"), Boolean(c.flags.recursive));
      c.io.log(`Deleted ${r.deleted} (${r.documents} documents, ${r.files} files, ${r.folders} subfolders)`);
    },
  },
  upload: {
    usage: "upload <project> <local-file> [--folder F] [--name N] [--overwrite]",
    summary: "upload a file of any type (an existing file is only replaced with --overwrite)",
    examples: ["claudeleaf upload \"My Paper\" ./plot.png --folder figures", "claudeleaf upload \"My Paper\" ./plot.png --overwrite"],
    async run(c) {
      const local = arg(c, 0, "local-file");
      const name = flagStr(c, "name") ?? path.basename(local);
      const r = await c.client.uploadFile(c.project, name, await readLocalFile(local), flagStr(c, "folder"), Boolean(c.flags.overwrite));
      c.io.log(`Uploaded ${r.path} as a ${r.type}${r.replaced ? " (replaced the existing one)" : ""}`);
    },
  },
  "download-file": {
    usage: "download-file <project> <path> [--save-as P] [--overwrite]",
    summary: "save a document or file in the download directory (default <project id>/<path>)",
    async run(c) {
      const f = await c.client.downloadFile(c.project, arg(c, 0, "path"));
      const id = (await c.client.projectInfo(c.project)).id;
      c.io.log(await saveDownload(c.config, flagStr(c, "save-as") ?? `${id}/${f.path}`, f.data, Boolean(c.flags.overwrite)));
    },
  },
  "download-project": {
    usage: "download-project <project> [--save-as P] [--overwrite]",
    summary: "save the whole project as a zip in the download directory",
    async run(c) {
      const id = (await c.client.projectInfo(c.project)).id;
      const zip = await c.client.downloadProjectZip(c.project);
      c.io.log(await saveDownload(c.config, flagStr(c, "save-as") ?? `${id}/project.zip`, zip, Boolean(c.flags.overwrite)));
    },
  },

  // ---- compile ----
  compile: {
    usage: "compile <project> [--draft] [--stop-on-first-error] [--log] [--warnings] [--bad-boxes]",
    summary: "recompile and print errors (exit 2 if it failed or has errors)",
    async run(c) {
      const result = await c.client.compile(c.project, {
        draft: Boolean(c.flags.draft),
        stopOnFirstError: Boolean(c.flags["stop-on-first-error"]),
      });
      c.io.log(`Status: ${result.status}`);
      c.io.log(`Errors: ${result.errors.length}  Warnings: ${result.warnings.length}  Bad boxes: ${result.badBoxes.length}`);
      for (const e of result.errors) c.io.log(`  error  ${fmtEntry(e)}`);
      if (c.flags.warnings) for (const w of result.warnings) c.io.log(`  warn   ${fmtEntry(w)}`);
      if (c.flags["bad-boxes"]) for (const b of result.badBoxes) c.io.log(`  box    ${fmtEntry(b)}`);
      if (c.flags.log) {
        c.io.log("\n--- output.log ---");
        c.io.raw(result.log);
      }
      // Exit non-zero when the compile failed or produced errors (useful in scripts).
      return result.success && result.errors.length === 0 ? 0 : 2;
    },
  },
  settings: {
    usage: `settings <project> [--compiler ${COMPILERS.join("|")}] [--root-doc P] [--image I]`,
    summary: "show or change the compiler, main file and TeX Live image",
    examples: ["claudeleaf settings \"My Paper\"", "claudeleaf settings \"My Paper\" --compiler xelatex --root-doc main.tex"],
    async run(c) {
      const compiler = flagStr(c, "compiler");
      const rootDoc = flagStr(c, "root-doc");
      const imageName = flagStr(c, "image");
      if (compiler === undefined && rootDoc === undefined && imageName === undefined) {
        const i = await c.client.projectInfo(c.project);
        c.io.log(`compiler  : ${i.compiler}`);
        c.io.log(`main file : ${i.rootDoc ?? i.rootDocId}`);
        c.io.log(`image     : ${i.imageName}`);
        return;
      }
      if (compiler !== undefined && !(COMPILERS as readonly string[]).includes(compiler)) {
        throw new ClaudeleafError(`--compiler must be one of: ${COMPILER_LIST}`);
      }
      const i = await c.client.setCompileSettings(c.project, { compiler, rootDoc, imageName });
      c.io.log(`compiler: ${i.compiler}  main file: ${i.rootDoc ?? i.rootDocId}  image: ${i.imageName}`);
    },
  },
  download: {
    usage: "download <project> [--file output.pdf] [--save-as P] [--overwrite]",
    summary: "compile and save a build output (pdf, log, ...) in the download directory",
    async run(c) {
      const file = flagStr(c, "file") ?? "output.pdf";
      const { result, data } = await c.client.fetchBuildOutput(c.project, file);
      if (!data) {
        c.io.log(`The build (${result.status}) has no ${file}. Available: ${result.outputFiles.map((f) => f.path).join(", ") || "none"}`);
        return 1;
      }
      const id = (await c.client.projectInfo(c.project)).id;
      c.io.log(await saveDownload(c.config, flagStr(c, "save-as") ?? `${id}/${file}`, data, Boolean(c.flags.overwrite)));
    },
  },
  render: {
    usage: "render <project> [--pages 1-3] [--dpi 100] [--out DIR]",
    summary: "compile and save PDF pages as PNG images (replacing earlier renders in DIR)",
    examples: ["claudeleaf render \"My Paper\" --pages 1-3 --dpi 80"],
    async run(c) {
      const { result, data } = await c.client.fetchBuildOutput(c.project, "output.pdf");
      if (!data) {
        c.io.log(`The build (${result.status}) produced no PDF; ${result.errors.length} error(s).`);
        for (const e of result.errors.slice(0, 10)) c.io.log(`  error  ${fmtEntry(e)}`);
        return 2;
      }
      const dpi = flagInt(c, "dpi") ?? 100;
      if (dpi < 50 || dpi > 200) throw new ClaudeleafError("--dpi must be between 50 and 200");
      const spec = flagStr(c, "pages") ?? "1";
      const rendered = await renderPdfPages(data, (total) => parsePageSpec(spec, total), dpi);
      const dir = flagStr(c, "out") ?? `${(await c.client.projectInfo(c.project)).id}/pages`;
      for (const p of rendered.pages) {
        c.io.log(await saveDownload(c.config, `${dir}/page-${p.page}.png`, p.png, true)); // disposable previews
      }
      c.io.log(`${rendered.pages.length} of ${rendered.totalPages} page(s) rendered at ${dpi} dpi`);
    },
  },

  // ---- history ----
  history: {
    usage: "history <project> [--limit N] [--before V] [--path P] [--json]",
    summary: "the project's history, newest first (page on with --before <next>)",
    examples: ["claudeleaf history \"My Paper\" --limit 10", "claudeleaf history \"My Paper\" --path main.tex"],
    async run(c) {
      const page = await c.client.history(c.project, { limit: flagInt(c, "limit"), before: flagInt(c, "before"), path: flagStr(c, "path") });
      if (c.flags.json) return void json(c, page);
      for (const u of page.updates) {
        c.io.log(`v${u.fromVersion}->${u.toVersion}  ${u.end || u.start}  ${u.users.join(", ") || "?"}  ${summarizeUpdate(u)}`);
      }
      if (page.nextBefore !== undefined) c.io.log(`more: --before ${page.nextBefore}`);
    },
  },
  changes: {
    usage: "changes <project> <from> <to> [--all]",
    summary: "which files differ between two history versions",
    async run(c) {
      const list = await c.client.changedFiles(c.project, int(arg(c, 0, "from"), "from"), int(arg(c, 1, "to"), "to"), Boolean(c.flags.all));
      for (const f of list) c.io.log(`${(f.operation ?? "same").padEnd(8)} ${f.path}${f.newPath ? " -> " + f.newPath : ""}`);
    },
  },
  show: {
    usage: "show <project> <path> <version>",
    summary: "print a document as it was at a history version",
    async run(c) {
      c.io.raw(await c.client.fileAtVersion(c.project, arg(c, 0, "path"), int(arg(c, 1, "version"), "version")));
    },
  },
  diff: {
    usage: "diff <project> <path> <from> <to> [--context N] [--json]",
    summary: "what changed in a file between two versions ({+added+} and [-removed-] inline)",
    examples: ["claudeleaf diff \"My Paper\" main.tex 120 135"],
    async run(c) {
      const d = await c.client.diffFile(c.project, arg(c, 0, "path"), int(arg(c, 1, "from"), "from"), int(arg(c, 2, "to"), "to"), flagInt(c, "context"));
      if (c.flags.json) return void json(c, d);
      c.io.log(`# ${d.path} v${d.fromVersion}..v${d.toVersion}: +${d.addedChars} -${d.removedChars} chars${d.identical ? " (identical)" : ""}`);
      c.io.raw(d.chunks.map((k) => (k.type === "added" ? `{+${k.text}+}` : k.type === "removed" ? `[-${k.text}-]` : k.text)).join("") + "\n");
    },
  },
  labels: {
    usage: "labels <project> [--json]",
    summary: "list history labels (named versions)",
    async run(c) {
      const l = await c.client.listLabels(c.project);
      if (c.flags.json) return void json(c, l);
      for (const x of l) c.io.log(`v${x.version}  ${x.comment}  (${x.user ?? "?"}, ${x.createdAt ?? "?"})  ${x.id}`);
    },
  },
  label: {
    usage: "label <project> <comment> [--version N]",
    summary: "label a history version (default: the latest)",
    async run(c) {
      const l = await c.client.createLabel(c.project, arg(c, 0, "comment"), flagInt(c, "version"));
      c.io.log(`Labelled v${l.version}: ${l.comment}`);
    },
  },
  unlabel: {
    usage: "unlabel <project> <label-id|comment>",
    summary: "delete a history label (the history itself is untouched)",
    async run(c) {
      c.io.log(`Deleted label ${(await c.client.deleteLabel(c.project, arg(c, 0, "label"))).comment}`);
    },
  },
  "restore-file": {
    usage: "restore-file <project> <path> <version>",
    summary: "bring a file back as of a version (an existing file is kept; a copy is made)",
    async run(c) {
      const r = await c.client.restoreFile(c.project, arg(c, 0, "path"), int(arg(c, 1, "version"), "version"));
      c.io.log(`Restored ${r.path ?? r.id}`);
    },
  },
  "revert-file": {
    usage: "revert-file <project> <path> <version> [--expected-version N]",
    summary: "replace a document's current text with its text at a version (in place)",
    async run(c) {
      const d = await c.client.revertFile(c.project, arg(c, 0, "path"), int(arg(c, 1, "version"), "version"), expectedVersion(c));
      c.io.log(`Reverted ${d.path} to its text at version ${c.args[1]}`);
    },
  },
  "restore-project": {
    usage: "restore-project <project> <version> --yes",
    summary: "put the WHOLE project back as of a version (labels the current state first; needs --yes)",
    examples: ["claudeleaf changes \"My Paper\" 120 999   # look first", "claudeleaf restore-project \"My Paper\" 120 --yes"],
    async run(c) {
      if (!c.flags.yes) throw new ClaudeleafError("restoring a whole project needs --yes (see `changes` first)");
      const r = await c.client.restoreProject(c.project, int(arg(c, 0, "version"), "version"));
      c.io.log(`Restored ${r.restored.length} file(s); previous state labelled "${r.safetyLabel.comment}"`);
    },
  },

  // ---- review & comments ----
  comment: {
    usage: "comment <project> <path> <start> <end> <text>",
    summary: "add a comment anchored to character offsets [start, end)",
    async run(c) {
      const p = arg(c, 0, "path");
      const start = int(arg(c, 1, "start"), "start");
      const end = int(arg(c, 2, "end"), "end");
      const text = arg(c, 3, "text");
      const created = await c.client.addComment(c.project, p, start, end, text);
      c.io.log(`Commented on ${created.path} (${created.line}:${created.column}, thread ${created.threadId})`);
    },
  },
  comments: {
    usage: "comments <project> <path>",
    summary: "list comment threads on a document",
    async run(c) {
      const p = arg(c, 0, "path");
      const list = await c.client.listComments(c.project, p);
      if (list.length === 0) {
        c.io.log("No comments.");
        return;
      }
      for (const item of list) {
        const state = item.resolved ? " [resolved]" : "";
        c.io.log(`${item.threadId}  ${item.line}:${item.column}  ${JSON.stringify(item.text)}${state}`);
        for (const m of item.messages) c.io.log(`    ${m.author ?? "?"}: ${m.content}`);
      }
    },
  },
  resolve: {
    usage: "resolve <project> <path> <threadId>...",
    summary: "resolve one or more comment threads",
    async run(c) {
      const p = arg(c, 0, "path");
      const ids = c.args.slice(1);
      if (ids.length === 0) throw new ClaudeleafError("'resolve' needs at least one thread id");
      const done = await c.client.resolveComments(c.project, p, ids);
      c.io.log(`Resolved ${done.length} comment thread(s) in ${p}.`);
    },
  },
  reopen: {
    usage: "reopen <project> <path> <threadId>...",
    summary: "reopen one or more resolved comment threads",
    async run(c) {
      const p = arg(c, 0, "path");
      const ids = c.args.slice(1);
      if (ids.length === 0) throw new ClaudeleafError("'reopen' needs at least one thread id");
      const done = await c.client.reopenComments(c.project, p, ids);
      c.io.log(`Reopened ${done.length} comment thread(s) in ${p}.`);
    },
  },
  "tracked-changes": {
    usage: "tracked-changes <project> [path]",
    summary: "list pending tracked changes (all documents if path is omitted)",
    async run(c) {
      const p = c.args[0];
      const list = await c.client.listTrackedChanges(c.project, p);
      if (list.length === 0) {
        c.io.log("No tracked changes.");
        return;
      }
      for (const ch of list) {
        const who = ch.author ?? ch.email ?? ch.userId ?? "?";
        const when = ch.timestamp ? ` ${ch.timestamp}` : "";
        const where = p === undefined ? `${ch.path} ` : "";
        c.io.log(`${ch.id}  ${where}${ch.line}:${ch.column}  ${ch.kind.padEnd(6)}  ${who}${when}  ${JSON.stringify(ch.text)}`);
      }
    },
  },
  accept: {
    usage: "accept <project> <path> [<id>... | --all | --before ISO-DATE]",
    summary: "accept pending tracked changes",
    async run(c) {
      const p = arg(c, 0, "path");
      let ids = c.args.slice(1);
      const beforeStr = flagStr(c, "before");
      const before = beforeStr !== undefined ? Date.parse(beforeStr) : undefined;
      if (before !== undefined && Number.isNaN(before)) {
        throw new ClaudeleafError(`--before is not a date: ${beforeStr}`);
      }
      if (ids.length === 0 && (Boolean(c.flags.all) || before !== undefined)) {
        ids = (await c.client.listTrackedChanges(c.project, p))
          .filter((ch) => before === undefined || (ch.timestamp !== undefined && Date.parse(ch.timestamp) < before))
          .map((ch) => ch.id);
      } else if (ids.length === 0) {
        throw new ClaudeleafError("'accept' needs change ids, --all or --before");
      }
      const accepted = await c.client.acceptTrackedChanges(c.project, p, ids);
      c.io.log(`Accepted ${accepted.length} tracked change(s) in ${p}.`);
    },
  },
};

// -- help -------------------------------------------------------------------
/** Commands handled by cli.ts itself, described here so help covers them too. */
const SESSION_COMMANDS: Record<string, { usage: string; summary: string }> = {
  login: { usage: "login", summary: "sign in through a browser window and cache the session" },
  doctor: { usage: "doctor", summary: "check the session and list your projects" },
  mcp: { usage: "mcp", summary: "run the MCP server over stdio (for Claude Code)" },
};

export interface Category {
  id: string;
  title: string;
  summary: string;
  commands: string[];
}

export const CATEGORIES: Category[] = [
  { id: "session", title: "Session", summary: "sign in, check the session, run the MCP server", commands: ["login", "doctor", "mcp"] },
  { id: "projects", title: "Projects", summary: "list, create, copy, rename, archive, trash and delete projects", commands: ["projects", "project-create", "project-copy", "project-rename", "archive", "trash", "project-delete"] },
  { id: "tags", title: "Tags", summary: "list and manage tags, file projects under them", commands: ["tags", "tag-create", "tag-rename", "tag-delete", "tag"] },
  { id: "read", title: "Reading and searching", summary: "project info, documents, line ranges, outline, search", commands: ["info", "ls", "cat", "read-lines", "outline", "search", "grep"] },
  { id: "edit", title: "Editing", summary: "change document text (with an optional concurrency check)", commands: ["append", "insert", "replace", "set"] },
  { id: "review", title: "Review and comments", summary: "comments, threads and tracked changes", commands: ["comment", "comments", "resolve", "reopen", "tracked-changes", "accept"] },
  { id: "files", title: "Folders and files", summary: "folders, moving things, upload and download", commands: ["mkdir", "mv", "rmdir", "upload", "download-file", "download-project"] },
  { id: "compile", title: "Compiling", summary: "compile, compiler settings, PDF and page images", commands: ["compile", "settings", "download", "render"] },
  { id: "history", title: "History and labels", summary: "browse, diff and restore past versions; label versions", commands: ["history", "changes", "show", "diff", "labels", "label", "unlabel", "restore-file", "revert-file", "restore-project"] },
];

const describe = (name: string): { usage: string; summary: string; examples?: string[] } | undefined =>
  COMMANDS[name] ?? SESSION_COMMANDS[name];

const width = (items: string[]): number => Math.max(...items.map((n) => n.length)) + 2;

/** The short overview: what `claudeleaf` and `claudeleaf --help` print. */
export function overviewText(): string {
  const w = width(CATEGORIES.map((c) => c.id));
  return [
    "claudeleaf - bring Claude into Overleaf",
    "",
    "Usage:",
    "  claudeleaf <command> [args]       run a command (the project is an id or a name)",
    "  claudeleaf help <category>        list the commands of a category",
    "  claudeleaf <command> --help       details and examples for one command",
    "",
    "Categories:",
    ...CATEGORIES.map((c) => `  ${c.id.padEnd(w)}${c.summary}`),
    "",
    "Start with `claudeleaf login`, then try `claudeleaf projects`.",
    "Every command at once: `claudeleaf help all`.",
  ].join("\n");
}

function categoryBody(cat: Category): string[] {
  const w = width(cat.commands.map((n) => describe(n)!.usage));
  return cat.commands.map((n) => {
    const d = describe(n)!;
    return `  ${d.usage.padEnd(w)}${d.summary}`;
  });
}

export function categoryText(cat: Category): string {
  return [`${cat.title} - ${cat.summary}`, "", ...categoryBody(cat), "", "`claudeleaf <command> --help` shows details and examples."].join("\n");
}

export function commandText(name: string): string {
  const d = describe(name)!;
  const cat = CATEGORIES.find((c) => c.commands.includes(name));
  return [
    `claudeleaf ${d.usage}`,
    "",
    `  ${d.summary}`,
    ...(d.examples?.length ? ["", "Examples:", ...d.examples.map((e) => `  ${e}`)] : []),
    ...(COMMANDS[name] && !COMMANDS[name].account
      ? ["", "<project> is a project id or name. Line, column and offset values are 0-based."]
      : []),
    ...(cat ? ["", `More like this: claudeleaf help ${cat.id}`] : []),
  ].join("\n");
}

/** Every command, grouped by category (`claudeleaf help all`). */
export function allCommandsText(): string {
  return [
    "claudeleaf - every command",
    "",
    ...CATEGORIES.flatMap((c) => [`${c.title}`, ...categoryBody(c), ""]),
    "`claudeleaf <command> --help` shows details and examples.",
  ].join("\n");
}

/** The known command or category closest to a mistyped word, if it is plausibly a typo. */
export function suggest(word: string): string | undefined {
  const names = [...Object.keys(COMMANDS), ...Object.keys(SESSION_COMMANDS), ...CATEGORIES.map((c) => c.id)];
  const distance = (a: string, b: string): number => {
    const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array<number>(b.length).fill(0)]);
    for (let j = 1; j <= b.length; j++) d[0][j] = j;
    for (let i = 1; i <= a.length; i++) {
      for (let j = 1; j <= b.length; j++) {
        d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      }
    }
    return d[a.length][b.length];
  };
  const best = names.map((n) => ({ n, d: distance(word.toLowerCase(), n) })).sort((x, y) => x.d - y.d)[0];
  return best && best.d <= Math.max(2, Math.floor(word.length / 3)) ? best.n : undefined;
}

/**
 * Text for `claudeleaf help [topic]`: nothing -> the overview; `all`; a category; or a command.
 * A name that is both (`projects`, `compile`, `history`, `tags`) shows the category, which lists the
 * command too; `claudeleaf <command> --help` shows the command itself.
 */
export function helpFor(topic?: string): string | undefined {
  if (!topic) return overviewText();
  if (topic === "all") return allCommandsText();
  const cat = CATEGORIES.find((c) => c.id === topic);
  if (cat) return categoryText(cat);
  return describe(topic) ? commandText(topic) : undefined;
}

/** `claudeleaf <name> --help`: the command if it is one, else the category of that name. */
export function helpForName(name: string): string | undefined {
  if (describe(name)) return commandText(name);
  const cat = CATEGORIES.find((c) => c.id === name);
  return cat ? categoryText(cat) : undefined;
}

/**
 * Run a table command. Returns its exit code, or `undefined` if `command` is not in the table.
 * Throws {@link ClaudeleafError} for usage mistakes and failed operations.
 */
export async function runCommand(
  client: OverleafClient,
  config: Config,
  command: string,
  { positionals, flags }: Parsed,
  io: Io,
): Promise<number | undefined> {
  const spec = COMMANDS[command];
  if (!spec) return undefined;
  const project = spec.account ? "" : positionals[0];
  if (!spec.account && !project) throw new ClaudeleafError(`'${command}' needs a project (id or name)\nusage: ${spec.usage}`);
  try {
    return (await spec.run({ client, config, project, args: spec.account ? positionals : positionals.slice(1), flags, io })) ?? 0;
  } catch (e) {
    if (e instanceof ClaudeleafError && /^missing </.test(e.message)) throw new ClaudeleafError(`${e.message}\nusage: ${spec.usage}`);
    throw e;
  }
}
