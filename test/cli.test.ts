import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { allCommandsText, CATEGORIES, COMMANDS, categoryText, commandText, helpFor, helpForName, overviewText, parseArgs, runCommand, suggest } from "../src/cliCommands.js";
import { Config } from "../src/config.js";
import { ClaudeleafError } from "../src/errors.js";

type Calls = [string, ...unknown[]][];

/** A client whose methods record their arguments and return canned values. */
function harness(returns: Record<string, unknown> = {}, stdin = "") {
  const calls: Calls = [];
  const out: string[] = [];
  const client = new Proxy({}, {
    get: (_t, name: string) => async (...a: unknown[]) => {
      calls.push([name, ...a]);
      const r = returns[name];
      return typeof r === "function" ? (r as (...x: unknown[]) => unknown)(...a) : r;
    },
  });
  const io = { log: (l: string) => void out.push(l + "\n"), raw: (t: string) => void out.push(t), stdin: async () => stdin };
  const run = async (line: string) => {
    const [command, ...rest] = line.match(/"[^"]*"|\S+/g)!.map((t) => t.replace(/^"|"$/g, ""));
    return runCommand(client as never, new Config(), command, parseArgs(rest), io);
  };
  return { run, calls, text: () => out.join("") };
}

describe("parseArgs", () => {
  it("separates positionals, value flags (both spellings) and boolean flags", () => {
    expect(parseArgs(["proj", "--count", "3", "--glob=*.tex", "--regex", "x"])).toEqual({
      positionals: ["proj", "x"],
      flags: { count: "3", glob: "*.tex", regex: true },
    });
  });

  it("treats everything after -- as positional, even if it looks like a flag", () => {
    expect(parseArgs(["p", "--", "--not-a-flag", "-x"]).positionals).toEqual(["p", "--not-a-flag", "-x"]);
  });

  it("does not swallow the next argument for a boolean flag", () => {
    expect(parseArgs(["--all", "proj"])).toEqual({ positionals: ["proj"], flags: { all: true } });
  });
});

describe("the command table", () => {
  it("files every command under exactly one help category", () => {
    const filed = CATEGORIES.flatMap((c) => c.commands);
    for (const name of Object.keys(COMMANDS)) expect(filed.filter((n) => n === name), name).toHaveLength(1);
    for (const name of filed) expect(COMMANDS[name] ?? ["login", "doctor", "mcp"].includes(name), name).toBeTruthy();
    expect(new Set(filed).size).toBe(filed.length);
  });

  it("starts every usage line with its command name", () => {
    for (const [name, c] of Object.entries(COMMANDS)) expect(c.usage.startsWith(name), name).toBe(true);
  });

  it("covers every capability added since the first CLI", () => {
    for (const name of [
      "read-lines", "outline", "grep", "mkdir", "mv", "rmdir", "upload", "download-file", "download-project",
      "settings", "download", "render", "history", "changes", "show", "diff", "labels", "label", "unlabel",
      "restore-file", "revert-file", "restore-project", "tags", "tag", "tag-create", "tag-rename", "tag-delete",
      "project-create", "project-copy", "project-rename", "archive", "trash", "project-delete",
    ]) expect(COMMANDS[name], name).toBeDefined();
  });

  it("returns undefined for an unknown command", async () => {
    expect(await harness().run("frobnicate p")).toBeUndefined();
  });

  it("asks for a project, and shows the usage when an argument is missing", async () => {
    await expect(harness().run("cat")).rejects.toThrow(/needs a project/);
    await expect(harness().run("cat proj")).rejects.toThrow(/missing <path>[\s\S]*usage: cat <project> <path>/);
    await expect(harness().run("read-lines p f.tex x")).rejects.toThrow(/start must be a whole number/);
  });
});

describe("reading", () => {
  it("cat prints the raw text; --json adds version and line count", async () => {
    const h = harness({ readDocument: "hello\n", readLines: { path: "a.tex", version: 7, totalLines: 2, text: "hello\n" } });
    await h.run("cat p a.tex");
    expect(h.text()).toBe("hello\n");
    const j = harness({ readLines: { path: "a.tex", version: 7, totalLines: 2, text: "hello\n" } });
    await j.run("cat p a.tex --json");
    expect(JSON.parse(j.text())).toEqual({ path: "a.tex", version: 7, totalLines: 2, text: "hello\n" });
  });

  it("read-lines passes 0-based inclusive bounds", async () => {
    const h = harness({ readLines: { path: "a.tex", version: 3, startLine: 2, endLine: 4, totalLines: 9, text: "x\ny\nz" } });
    await h.run("read-lines p a.tex 2 4");
    expect(h.calls).toEqual([["readLines", "p", "a.tex", 2, 4]]);
    expect(h.text()).toContain("lines 2-4 of 9 (version 3)");
    const open = harness({ readLines: { path: "a", version: 1, startLine: 5, endLine: 8, totalLines: 9, text: "" } });
    await open.run("read-lines p a.tex 5");
    expect(open.calls[0]).toEqual(["readLines", "p", "a.tex", 5, undefined]);
  });

  it("outline indents by level", async () => {
    const h = harness({ outline: [
      { command: "section", level: 2, title: "Intro", startLine: 0, endLine: 9 },
      { command: "subsection", level: 3, title: "Aim", startLine: 4, endLine: 9 },
    ] });
    await h.run("outline p main.tex");
    expect(h.text()).toBe("Intro  (section, lines 0-9)\n  Aim  (subsection, lines 4-9)\n");
  });

  it("search keeps its output and gains --regex / --ignore-case", async () => {
    const h = harness({ search: [{ line: 1, column: 2, offset: 9, length: 3 }] });
    await h.run('search p a.tex "ab+" --regex --ignore-case');
    expect(h.calls).toEqual([["search", "p", "a.tex", "ab+", { regex: true, caseSensitive: false }]]);
    expect(h.text()).toBe("line 1, col 2 (offset 9)\n");
  });

  it("grep prints path:line:col with context and a summary", async () => {
    const h = harness({ searchProject: {
      query: "x", totalMatches: 1, filesSearched: 3, truncated: true, errors: [{ path: "bad.tex", error: "gone" }],
      files: [{ path: "main.tex", matches: [{ line: 5, column: 1, length: 1, text: "a x b", before: ["prev"], after: ["next"] }] }],
    } });
    await h.run("grep p x --glob *.tex --context 1 --max 5 --ignore-case");
    expect(h.calls[0]).toEqual(["searchProject", "p", "x", { regex: false, caseSensitive: false, glob: "*.tex", context: 1, maxMatches: 5 }]);
    expect(h.text()).toBe(
      "main.tex-4-  prev\nmain.tex:5:1: a x b\nmain.tex-6-  next\n" +
        "1 match(es) in 1 file(s), 3 searched (truncated: raise --max)\nwarning: could not read bad.tex: gone\n",
    );
  });

  it("ls lists documents and, with --folders, folders", async () => {
    const h = harness({ listDocuments: [{ type: "doc", path: "main.tex" }], listFolders: [{ path: "figs" }] });
    await h.run("ls p --all --folders");
    expect(h.calls[0]).toEqual(["listDocuments", "p", true]);
    expect(h.text()).toBe("doc   main.tex\ndir   figs\n");
  });
});

describe("editing", () => {
  it("passes --expected-version to every write", async () => {
    const h = harness({ replaceText: 2 }, "from stdin");
    await h.run("append p a.tex text --expected-version 4");
    await h.run("insert p a.tex 1 0 hi --expected-version 5");
    await h.run("replace p a.tex old new --count 2 --expected-version 6");
    await h.run("set p a.tex --expected-version 7");
    expect(h.calls).toEqual([
      ["append", "p", "a.tex", "text", 4],
      ["insert", "p", "a.tex", 1, 0, "hi", 5],
      ["replaceText", "p", "a.tex", "old", "new", 2, 6],
      ["setText", "p", "a.tex", "from stdin", 7],
    ]);
  });

  it("writes without a version check when the flag is absent, and reads stdin for -", async () => {
    const h = harness({}, "piped");
    await h.run("append p a.tex -");
    expect(h.calls[0]).toEqual(["append", "p", "a.tex", "piped", undefined]);
  });

  it("rejects a non-numeric --expected-version", async () => {
    await expect(harness().run("append p a.tex x --expected-version abc")).rejects.toThrow(/--expected-version must be a whole number/);
  });
});

describe("structure", () => {
  it("mkdir splits the path into name and parent", async () => {
    const h = harness();
    await h.run("mkdir p figures/plots");
    await h.run("mkdir p top");
    expect(h.calls).toEqual([["createFolder", "p", "plots", "figures"], ["createFolder", "p", "top", undefined]]);
  });

  it("mv, rmdir", async () => {
    const h = harness({ moveEntity: { moved: "a.tex", to: "" }, deleteFolder: { deleted: "old", documents: 2, files: 1, folders: 0 } });
    await h.run("mv p a.tex figures");
    await h.run("mv p a.tex");
    await h.run("rmdir p old --recursive");
    await h.run("rmdir p old");
    expect(h.calls).toEqual([
      ["moveEntity", "p", "a.tex", "figures"],
      ["moveEntity", "p", "a.tex", undefined],
      ["deleteFolder", "p", "old", true],
      ["deleteFolder", "p", "old", false],
    ]);
    expect(h.text()).toContain("Moved a.tex to /");
    expect(h.text()).toContain("Deleted old (2 documents, 1 files, 0 subfolders)");
  });
});

describe("files and downloads", () => {
  let dir: string;
  let saved: string | undefined;
  beforeEach(async () => {
    saved = process.env.CLAUDELEAF_DOWNLOAD_DIR;
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "claudeleaf-cli-"));
    process.env.CLAUDELEAF_DOWNLOAD_DIR = dir;
  });
  afterEach(async () => {
    if (saved === undefined) delete process.env.CLAUDELEAF_DOWNLOAD_DIR;
    else process.env.CLAUDELEAF_DOWNLOAD_DIR = saved;
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("upload reads the local file, names it after the file and honours --folder/--overwrite", async () => {
    const f = path.join(dir, "fig.bin");
    await fs.writeFile(f, Buffer.from([1, 2, 3]));
    const h = harness({ uploadFile: { path: "img/fig.bin", type: "file", replaced: true } });
    await h.run(`upload p ${f} --folder img --overwrite`);
    const [name, , data, folder, overwrite] = [h.calls[0][2], 0, h.calls[0][3], h.calls[0][4], h.calls[0][5]] as [string, number, Buffer, string, boolean];
    expect([name, [...data], folder, overwrite]).toEqual(["fig.bin", [1, 2, 3], "img", true]);
    expect(h.text()).toContain("replaced the existing one");
    await h.run(`upload p ${f} --name other.bin`);
    expect(h.calls[1][2]).toBe("other.bin");
  });

  it("download-file saves under the download directory and prints the path", async () => {
    const h = harness({ downloadFile: { path: "a/b.tex", type: "doc", data: Buffer.from("x") }, projectInfo: { id: "PID" } });
    await h.run("download-file p a/b.tex");
    expect(h.text().trim()).toBe(path.join(dir, "PID", "a", "b.tex"));
    expect(await fs.readFile(path.join(dir, "PID", "a", "b.tex"), "utf8")).toBe("x");
    await expect(h.run("download-file p a/b.tex")).rejects.toThrow(/overwrite/); // no silent overwrite
    await expect(h.run("download-file p a/b.tex --save-as ../escape")).rejects.toThrow(/outside/);
  });

  it("download saves a build output, or lists what exists", async () => {
    const ok = harness({ fetchBuildOutput: { result: { status: "success", outputFiles: [] }, data: Buffer.from("%PDF") }, projectInfo: { id: "PID" } });
    await ok.run("download p --save-as out/x.pdf");
    expect(ok.calls[0]).toEqual(["fetchBuildOutput", "p", "output.pdf"]);
    expect(await fs.readFile(path.join(dir, "out", "x.pdf"), "utf8")).toBe("%PDF");
    const none = harness({ fetchBuildOutput: { result: { status: "failure", outputFiles: [{ path: "output.log" }] } } });
    expect(await none.run("download p")).toBe(1);
    expect(none.text()).toContain("has no output.pdf. Available: output.log");
  });

  it("render saves PNGs and explains when there is no PDF", async () => {
    const none = harness({ fetchBuildOutput: { result: { status: "failure", errors: [{ file: "a.tex", line: 3, message: "boom" }], outputFiles: [] } } });
    expect(await none.run("render p")).toBe(2);
    expect(none.text()).toContain("a.tex:3: boom");
    await expect(harness().run("render p --dpi 10")).rejects.toThrow(); // no build result: fails before rendering
  });
});

describe("compile and settings", () => {
  const result = (over: Record<string, unknown> = {}) => ({
    status: "success", success: true, errors: [], warnings: [{ file: "a.tex", line: 2, message: "w" }],
    badBoxes: [{ file: "a.tex", line: 9, message: "Overfull \\hbox" }], log: "LOG", ...over,
  });

  it("prints the bad box count, lists them with --bad-boxes, and exits 0 on a clean build", async () => {
    const h = harness({ compile: result() });
    expect(await h.run("compile p --bad-boxes --warnings")).toBe(0);
    expect(h.text()).toContain("Errors: 0  Warnings: 1  Bad boxes: 1");
    expect(h.text()).toContain("box    a.tex:9: Overfull \\hbox");
    expect(h.text()).toContain("warn   a.tex:2: w");
  });

  it("exits 2 when the build failed or has errors", async () => {
    expect(await harness({ compile: result({ errors: [{ file: "a.tex", line: 1, message: "bad" }] }) }).run("compile p")).toBe(2);
    expect(await harness({ compile: result({ success: false }) }).run("compile p")).toBe(2);
  });

  it("settings shows the current values with no flags, and changes them with flags", async () => {
    const info = { compiler: "pdflatex", rootDoc: "main.tex", imageName: "texlive-full:2026.1" };
    const show = harness({ projectInfo: info });
    await show.run("settings p");
    expect(show.text()).toContain("compiler  : pdflatex");
    const set = harness({ setCompileSettings: { ...info, compiler: "xelatex" } });
    await set.run("settings p --compiler xelatex --root-doc chapters/t.tex --image texlive-full:2025.1");
    expect(set.calls).toEqual([["setCompileSettings", "p", { compiler: "xelatex", rootDoc: "chapters/t.tex", imageName: "texlive-full:2025.1" }]]);
    await expect(harness().run("settings p --compiler word")).rejects.toThrow(/--compiler must be one of/);
  });
});

describe("projects and tags", () => {
  it("projects keeps its format and adds tags; --tag filters", async () => {
    const h = harness({ listProjectsWithTags: [
      { id: "a1", name: "Thesis", accessLevel: "owner", archived: true, trashed: false, tags: ["Work", "Uni"] },
      { id: "b2", name: "Notes", accessLevel: "readOnly", archived: false, trashed: false, tags: [] },
    ] });
    await h.run("projects --tag Work");
    expect(h.calls[0]).toEqual(["listProjectsWithTags", "Work"]);
    expect(h.text()).toBe("a1  Thesis  [owner A]  tags: Work, Uni\nb2  Notes  [readOnly]\n");
  });

  it("account commands take no project", async () => {
    const h = harness({ createTag: { name: "T", id: "t1" }, createProject: { name: "P", id: "p1" }, listTags: [{ id: "t1", name: "T", color: "#fff", projectCount: 2, projectIds: [] }] });
    await h.run("tag-create T --color #123456");
    await h.run("project-create P --template example");
    await h.run("tags");
    expect(h.calls.map((c) => c.slice(0, 3))).toEqual([["createTag", "T", "#123456"], ["createProject", "P", "example"], ["listTags"]]);
    expect(h.text()).toContain("t1  T  #fff  2 project(s)");
    await expect(harness().run("project-create P --template weird")).rejects.toThrow(/--template/);
  });

  it("tag, project-copy, archive, trash and project-delete map to the SDK", async () => {
    const h = harness({
      tagProject: { project: "p", tag: "T", tagged: true }, copyProject: { name: "C", id: "c1" },
      setArchived: { id: "p", archived: true }, setTrashed: { id: "p", trashed: false }, deleteProject: { name: "Thesis", id: "p" },
    });
    await h.run("tag p T --remove");
    await h.run("project-copy p Copy --tags a,b");
    await h.run("archive p");
    await h.run("archive p --undo");
    await h.run("trash p --undo");
    await h.run("project-delete p Thesis");
    expect(h.calls).toEqual([
      ["tagProject", "p", "T", true],
      ["copyProject", "p", "Copy", ["a", "b"]],
      ["setArchived", "p", true],
      ["setArchived", "p", false],
      ["setTrashed", "p", false],
      ["deleteProject", "p", "Thesis"],
    ]);
  });

  it("project-delete without the exact name does not call the SDK", async () => {
    const h = harness();
    await expect(h.run("project-delete p")).rejects.toThrow(/missing <exact-name>/);
    expect(h.calls).toEqual([]);
  });
});

describe("history", () => {
  const entry = { fromVersion: 5, toVersion: 8, end: "2026-10-18T10:00:00.000Z", start: "", users: ["Ada"], edited: ["main.tex"], added: [], removed: [], renamed: [], labels: [{ comment: "v1" }], origin: undefined };

  it("history prints one line per entry and the --before for the next page", async () => {
    const h = harness({ history: { updates: [entry], nextBefore: 5 } });
    await h.run("history p --limit 1 --path main.tex");
    expect(h.calls[0]).toEqual(["history", "p", { limit: 1, before: undefined, path: "main.tex" }]);
    expect(h.text()).toBe("v5->8  2026-10-18T10:00:00.000Z  Ada  edited main.tex; [labels: v1]\nmore: --before 5\n");
  });

  it("diff shows added and removed text inline", async () => {
    const h = harness({ diffFile: { path: "a.tex", fromVersion: 1, toVersion: 2, identical: false, addedChars: 3, removedChars: 1, chunks: [
      { type: "unchanged", text: "ver" }, { type: "added", text: "NEW" }, { type: "removed", text: "x" }, { type: "unchanged", text: "end" },
    ] } });
    await h.run("diff p a.tex 1 2 --context 10");
    expect(h.calls[0]).toEqual(["diffFile", "p", "a.tex", 1, 2, 10]);
    expect(h.text()).toBe("# a.tex v1..v2: +3 -1 chars\nver{+NEW+}[-x-]end\n");
  });

  it("changes, show, labels, label, unlabel", async () => {
    const h = harness({
      changedFiles: [{ path: "a.tex", operation: "edited" }, { path: "b.tex", operation: "renamed", newPath: "c.tex" }],
      fileAtVersion: "old text", listLabels: [{ version: 5, comment: "draft", user: "Ada", createdAt: "now", id: "l1" }],
      createLabel: { version: 8, comment: "final" }, deleteLabel: { comment: "draft" },
    });
    await h.run("changes p 1 8 --all");
    await h.run("show p a.tex 5");
    await h.run("labels p");
    await h.run('label p "final" --version 8');
    await h.run("unlabel p draft");
    expect(h.calls).toEqual([
      ["changedFiles", "p", 1, 8, true], ["fileAtVersion", "p", "a.tex", 5], ["listLabels", "p"],
      ["createLabel", "p", "final", 8], ["deleteLabel", "p", "draft"],
    ]);
    expect(h.text()).toContain("edited   a.tex\nrenamed  b.tex -> c.tex\nold text");
  });

  it("restore-file and revert-file map to the SDK", async () => {
    const h = harness({ restoreFile: { path: "a (Restored on x).tex" }, revertFile: { path: "a.tex" } });
    await h.run("restore-file p a.tex 5");
    await h.run("revert-file p a.tex 5 --expected-version 9");
    expect(h.calls).toEqual([["restoreFile", "p", "a.tex", 5], ["revertFile", "p", "a.tex", 5, 9]]);
  });

  it("restore-project needs --yes and does nothing without it", async () => {
    const h = harness({ restoreProject: { restored: [{}, {}], safetyLabel: { comment: "Before restoring to version 5" } } });
    await expect(h.run("restore-project p 5")).rejects.toBeInstanceOf(ClaudeleafError);
    expect(h.calls).toEqual([]);
    await h.run("restore-project p 5 --yes");
    expect(h.calls).toEqual([["restoreProject", "p", 5]]);
    expect(h.text()).toContain('Restored 2 file(s); previous state labelled "Before restoring to version 5"');
  });
});

describe("help", () => {
  it("the overview is short and lists every category", () => {
    const text = overviewText();
    expect(text.split("\n").length).toBeLessThanOrEqual(22);
    for (const c of CATEGORIES) expect(text).toContain(c.id);
    expect(text).toContain("claudeleaf help <category>");
    expect(text).toContain("claudeleaf <command> --help");
    expect(text).not.toContain("--expected-version"); // no command-level detail up here
  });

  it("each category lists exactly its own commands", () => {
    for (const cat of CATEGORIES) {
      const text = categoryText(cat);
      for (const n of cat.commands) expect(text, n).toMatch(new RegExp(`^  ${n.replace(/[-]/g, "\\-")}\\b`, "m"));
      const others = CATEGORIES.filter((c) => c !== cat).flatMap((c) => c.commands).filter((n) => !cat.commands.includes(n));
      for (const n of others.slice(0, 5)) expect(text, n).not.toMatch(new RegExp(`^  ${n.replace(/[-]/g, "\\-")}( |$)`, "m"));
    }
  });

  it("help all documents every command with its usage", () => {
    const text = allCommandsText();
    for (const c of Object.values(COMMANDS)) expect(text).toContain(c.usage);
    for (const n of ["login", "doctor", "mcp"]) expect(text).toContain(n);
  });

  it("a command's help has its usage, summary, examples and a pointer to its category", () => {
    const text = commandText("grep");
    expect(text).toContain("claudeleaf grep <project> <query>");
    expect(text).toContain(COMMANDS.grep.summary);
    expect(text).toContain("Examples:");
    expect(text).toContain("--glob");
    expect(text).toContain("More like this: claudeleaf help read");
    expect(commandText("login")).toContain("claudeleaf login");
    expect(text).toContain("<project> is a project id or name");
    expect(commandText("projects")).not.toContain("<project> is a project id"); // an account command has no project
  });

  it("help <topic> prefers the category when a name is both, and --help shows the command", () => {
    expect(helpFor("projects")).toContain("Projects - ");
    expect(helpFor("history")).toContain("History and labels - ");
    expect(helpFor("grep")).toContain("Examples:");
    expect(helpFor()).toBe(overviewText());
    expect(helpFor("nonsense")).toBeUndefined();
    expect(helpForName("projects")).toContain("claudeleaf projects [--tag T]"); // the command, not the category
    expect(helpForName("files")).toContain("Folders and files - "); // not a command: the category
    expect(helpForName("nonsense")).toBeUndefined();
  });

  it("suggests the intended command for a typo, and nothing for gibberish", () => {
    expect(suggest("histroy")).toBe("history");
    expect(suggest("projcets")).toBe("projects");
    expect(suggest("compil")).toBe("compile");
    expect(suggest("grpe")).toBe("grep");
    expect(suggest("zzzzzzzz")).toBeUndefined();
  });
});

describe("the real binary", () => {
  const cli = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "src", "cli.ts");
  const run = (...args: string[]) => {
    const r = spawnSync(process.execPath, ["--import", "tsx", cli, ...args], { encoding: "utf8", env: { ...process.env, CLAUDELEAF_HOME: os.tmpdir() } });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };

  it("prints only the short overview with no arguments (and exits 1), or with --help (exit 0)", () => {
    const bare = run();
    expect(bare.code).toBe(1);
    expect(bare.out).toBe(overviewText() + "\n");
    const help = run("--help");
    expect([help.code, help.out]).toEqual([0, overviewText() + "\n"]);
  });

  it("help <category>, <command> --help and help all need no session or network", () => {
    expect(run("help", "files").out).toContain("Folders and files - ");
    expect(run("grep", "--help").out).toContain("Examples:");
    expect(run("projects", "--help").out).toContain("claudeleaf projects [--tag T]");
    expect(run("help", "all").out).toContain("restore-project <project> <version> --yes");
  });

  it("a mistyped command gets a short error and a suggestion, not the whole help", () => {
    const r = run("histroy", "proj");
    expect(r.code).toBe(1);
    expect(r.err).toContain("Did you mean 'history'?");
    expect(r.err.split("\n").length).toBeLessThanOrEqual(4);
    expect(r.out).toBe("");
  });

  it("does not mistake --help after -- for a help request", () => {
    const r = run("append", "--", "--help"); // would append the text "--help"; here it fails for lack of a project/session instead
    expect(r.out).not.toContain("Examples:");
  });
});
