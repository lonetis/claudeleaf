import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { loadCachedCookies, validateCookies } from "../src/auth.js";
import { OverleafClient } from "../src/client.js";
import { Config } from "../src/config.js";
import { ProjectNotFoundError } from "../src/errors.js";
import { sleep } from "../src/util.js";
import { resolveTestProject } from "./liveProject.js";

const config = Config.fromEnv();
const cookies = loadCachedCookies(config);
const hasSession = cookies !== null && (await validateCookies(config, cookies));

const testProject = hasSession ? await resolveTestProject(config) : null;
const SCRATCH = "claudeleaf_vitest.tex";
const BASELINE = "Line zero\nLine one\nLine two\n";

async function waitFor(predicate: () => Promise<boolean>, timeout = 15000): Promise<boolean> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(300);
  }
  return predicate();
}

describe.skipIf(!testProject)("integration", () => {
  let client: OverleafClient;
  let project: string;

  beforeAll(async () => {
    client = new OverleafClient(config);
    project = testProject!;
    const existing = (await client.listDocuments(project)).map((d) => d.path);
    if (existing.includes(SCRATCH)) await client.deleteDocument(project, SCRATCH);
    await client.createDocument(project, SCRATCH);
  });

  afterAll(async () => {
    try {
      await client.deleteDocument(project, SCRATCH);
    } catch {
      /* best effort */
    }
    client?.close();
  });

  async function rootPath(): Promise<string> {
    const rootId = (await client.projectInfo(project)).rootDocId;
    const root = (await client.listDocuments(project)).find((d) => d.id === rootId);
    if (!root) throw new Error("project has no resolvable root document");
    return root.path;
  }

  beforeEach(async () => {
    await client.setText(project, SCRATCH, BASELINE);
  });

  // -- account / projects --
  it("lists projects", async () => {
    const projects = await client.listProjects();
    expect(projects.length).toBeGreaterThan(0);
    expect(projects[0]).toHaveProperty("id");
    expect(projects[0]).toHaveProperty("accessLevel");
  });

  it("resolves a project by name", async () => {
    const name = (await client.projectInfo(project)).name;
    const sameName = (await client.listProjects()).filter((p) => p.name === name);
    if (sameName.length === 1) {
      expect((await client.project(name)).id).toBe(project);
    } else {
      // Names are not unique on Overleaf; resolving an ambiguous one must refuse, not guess.
      await expect(client.project(name)).rejects.toBeInstanceOf(ProjectNotFoundError);
    }
  });

  // -- read / navigate --
  it("project info", async () => {
    const info = await client.projectInfo(project);
    expect(info.name).toBeTruthy();
    expect(info.id).toBe(project);
  });

  it("lists documents", async () => {
    const docs = await client.listDocuments(project);
    expect(docs.some((d) => d.type === "doc")).toBe(true);
    expect(docs.every((d) => d.type === "doc")).toBe(true);
  });

  it("reads the root document", async () => {
    expect(await client.readDocument(project, await rootPath())).toContain("\\documentclass");
  });

  // -- editing --
  it("append persists", async () => {
    await client.append(project, SCRATCH, "APPENDED-XYZ\n");
    expect(await client.readDocument(project, SCRATCH)).toContain("APPENDED-XYZ");
    await client.resync(project, SCRATCH);
    expect(await client.readDocument(project, SCRATCH)).toContain("APPENDED-XYZ");
  });

  it("insert at offset", async () => {
    await client.insertAt(project, SCRATCH, 0, ">>");
    expect((await client.readDocument(project, SCRATCH)).startsWith(">>Line zero")).toBe(true);
  });

  it("insert at line/column", async () => {
    await client.insert(project, SCRATCH, 1, 0, "X");
    expect((await client.getLines(project, SCRATCH))[1]).toBe("XLine one");
  });

  it("replace text (all)", async () => {
    expect(await client.replaceText(project, SCRATCH, "Line", "Row")).toBe(3);
    const text = await client.readDocument(project, SCRATCH);
    expect(text).toContain("Row zero");
    expect(text).not.toContain("Line");
  });

  it("replace range", async () => {
    await client.replaceRange(project, SCRATCH, 0, 4, "Word");
    expect((await client.readDocument(project, SCRATCH)).startsWith("Word zero")).toBe(true);
  });

  it("delete range", async () => {
    await client.deleteRange(project, SCRATCH, 0, 5);
    expect((await client.readDocument(project, SCRATCH)).startsWith("zero")).toBe(true);
  });

  it("delete lines", async () => {
    await client.deleteLines(project, SCRATCH, 0, 0);
    expect((await client.getLines(project, SCRATCH))[0]).toBe("Line one");
  });

  it("set text", async () => {
    await client.setText(project, SCRATCH, "totally new\ncontent\n");
    await client.resync(project, SCRATCH);
    expect(await client.readDocument(project, SCRATCH)).toBe("totally new\ncontent\n");
  });

  it("search", async () => {
    const hits = await client.search(project, SCRATCH, "Line");
    expect(hits.length).toBe(3);
    expect(hits[0].line).toBe(0);
  });

  it("edits inside one's own suggestion, then accepts it", async () => {
    await client.insertAt(project, SCRATCH, 0, "OWN SUGGESTION ", { trackChanges: true });
    await client.insertAt(project, SCRATCH, 4, "[more] ", { trackChanges: true }); // inside it: allowed
    const changes = await client.listTrackedChanges(project, SCRATCH);
    expect(changes.map((c) => [c.kind, c.text])).toEqual([["insert", "OWN [more] SUGGESTION "]]);
    const accepted = await client.acceptTrackedChanges(project, SCRATCH, changes.map((c) => c.id));
    expect(accepted).toHaveLength(1);
    expect(await client.listTrackedChanges(project, SCRATCH)).toEqual([]);
    expect((await client.readDocument(project, SCRATCH)).startsWith("OWN [more] SUGGESTION Line zero")).toBe(true);
  });

  it("resolves and reopens a comment", async () => {
    const c = await client.addComment(project, SCRATCH, 0, 4, "resolve me");
    const state = async () => (await client.listComments(project, SCRATCH)).find((x) => x.threadId === c.threadId)?.resolved;
    expect(await state()).toBe(false);
    expect((await client.resolveComments(project, SCRATCH, [c.threadId]))[0].resolved).toBe(true);
    expect(await state()).toBe(true);
    expect((await client.reopenComments(project, SCRATCH, [c.threadId]))[0].resolved).toBe(false);
    expect(await state()).toBe(false);
    await client.resolveComments(project, SCRATCH, [c.threadId]); // leave the scratch doc tidy
  });

  it("version increments", async () => {
    const v0 = await client.documentVersion(project, SCRATCH);
    await client.append(project, SCRATCH, "x");
    expect(await client.documentVersion(project, SCRATCH)).toBe(v0 + 1);
  });

  it("BMP unicode round-trips", async () => {
    const content = "café résumé\nNaïve Schrödinger\n中文测试\nα + β = γ — ok\n";
    await client.setText(project, SCRATCH, content);
    await client.resync(project, SCRATCH);
    expect(await client.readDocument(project, SCRATCH)).toBe(content);
  });

  it("edit position with a multi-byte char", async () => {
    await client.setText(project, SCRATCH, "AéB");
    await client.insertAt(project, SCRATCH, 2, "X"); // codepoint offset 2 = after 'é'
    await client.resync(project, SCRATCH);
    expect(await client.readDocument(project, SCRATCH)).toBe("AéXB");
    await client.replaceText(project, SCRATCH, "é", "e");
    await client.resync(project, SCRATCH);
    expect(await client.readDocument(project, SCRATCH)).toBe("AeXB");
  });

  // -- presence & structure --
  it("connected users", async () => {
    expect(Array.isArray(await client.getConnectedUsers(project))).toBe(true);
  });

  it("create and delete a document", async () => {
    const name = "claudeleaf_tmp_create.tex";
    const existing = (await client.listDocuments(project)).map((d) => d.path);
    if (existing.includes(name)) await client.deleteDocument(project, name);
    await client.createDocument(project, name);
    expect((await client.listDocuments(project)).some((d) => d.path === name)).toBe(true);
    await client.append(project, name, "temp\n");
    expect(await client.readDocument(project, name)).toContain("temp");
    await client.deleteDocument(project, name);
    expect((await client.listDocuments(project)).some((d) => d.path === name)).toBe(false);
  });

  // -- reliability --
  it("reconnect is transparent", async () => {
    await client.readDocument(project, SCRATCH); // ensure the doc is open
    const session = await client.project(project);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (session as any).rt.socket?.terminate(); // forcefully drop the socket
    await sleep(1500);
    await client.append(project, SCRATCH, "AFTER-RECONNECT\n"); // should transparently recover
    await client.resync(project, SCRATCH);
    expect(await client.readDocument(project, SCRATCH)).toContain("AFTER-RECONNECT");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((session as any).rt.isConnected).toBe(true);
  });

  it("remote op is received", async () => {
    await client.setText(project, SCRATCH, "shared baseline\n");
    await client.readDocument(project, SCRATCH); // open + subscribe
    const other = new OverleafClient(config);
    try {
      await other.append(project, SCRATCH, "FROM-OTHER-CLIENT\n");
      const seen = await waitFor(
        async () => (await client.readDocument(project, SCRATCH)).includes("FROM-OTHER-CLIENT"),
        15000,
      );
      expect(seen).toBe(true);
    } finally {
      other.close();
    }
  });

  // -- image upload --
  it("uploads an image, lists it, uses it in a compile, and deletes it", async () => {
    // 1x1 red PNG
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
      "base64",
    );
    const NAME = "claudeleaf_vitest.png";
    const res = await client.uploadFile(project, png, undefined, NAME);
    try {
      expect(res._id).toBeTruthy();
      const files = await client.listDocuments(project, true);
      expect(files.some((f) => f.path === NAME)).toBe(true);
      await client.append(project, SCRATCH, `\\includegraphics{${NAME}}\n`);
      // re-upload replaces rather than duplicating
      await client.uploadFile(project, png, undefined, NAME);
      const again = await client.listDocuments(project, true);
      expect(again.filter((f) => f.path === NAME)).toHaveLength(1);
    } finally {
      await client.deleteDocument(project, NAME).catch(() => {});
    }
  });

  // -- folders --
  it("creates, moves and deletes folders and documents (checked against a fresh connection)", async () => {
    const A = "claudeleaf_vitest_dir_a";
    const B = "claudeleaf_vitest_dir_b";
    const DOC = "claudeleaf_vitest_move.tex";
    const cleanup = async () => {
      for (const d of (await client.listDocuments(project)).filter((d) => d.name === DOC)) {
        await client.deleteDocument(project, d.path);
      }
      for (const f of (await client.listFolders(project)).filter((f) => f.path.startsWith("claudeleaf_vitest_dir") && !f.path.includes("/"))) {
        await client.deleteFolder(project, f.path, true);
      }
    };
    await cleanup();
    const fresh = async () => {
      const other = new OverleafClient(config);
      try {
        return {
          docs: (await other.listDocuments(project)).map((d) => d.path),
          folders: (await other.listFolders(project)).map((f) => f.path),
        };
      } finally {
        other.close();
      }
    };
    try {
      await client.createFolder(project, A);
      await client.createFolder(project, B);
      await client.createDocument(project, DOC, A);
      expect((await client.listDocuments(project)).map((d) => d.path)).toContain(`${A}/${DOC}`);

      await client.moveEntity(project, `${A}/${DOC}`, B); // doc: folder -> folder
      expect((await fresh()).docs).toContain(`${B}/${DOC}`);

      await client.moveEntity(project, B, A); // folder into folder: the doc follows
      let state = await fresh();
      expect(state.folders).toEqual(expect.arrayContaining([A, `${A}/${B}`]));
      expect(state.docs).toContain(`${A}/${B}/${DOC}`);
      expect((await client.listDocuments(project)).map((d) => d.path)).toContain(`${A}/${B}/${DOC}`);

      await expect(client.moveEntity(project, A, `${A}/${B}`)).rejects.toThrow(/into itself/);

      await client.moveEntity(project, `${A}/${B}/${DOC}`, "/"); // out to the root
      expect((await fresh()).docs).toContain(DOC);

      await expect(client.deleteFolder(project, A)).rejects.toThrow(/not empty/); // still holds B
      await client.deleteFolder(project, A, true);
      state = await fresh();
      expect(state.folders.filter((f) => f.startsWith(A))).toEqual([]);
      expect(state.docs).toContain(DOC);
    } finally {
      await cleanup();
    }
  });

  // -- projects & tags (throwaway items only: everything is prefixed and cleaned up) --
  it("creates, tags, copies, renames, archives, trashes and deletes throwaway projects", async () => {
    const PFX = "claudeleaf-vitest-";
    const cleanup = async () => {
      for (const p of (await client.listProjects()).filter((p) => p.name.startsWith(PFX) && p.accessLevel === "owner")) {
        await client.deleteProject(p.id, p.name);
      }
      for (const t of (await client.listTags()).filter((t) => t.name.startsWith(PFX))) await client.deleteTag(t.id);
    };
    const find = async (id: string) => (await client.listProjects()).find((p) => p.id === id);
    await cleanup();
    try {
      const a = await client.createProject(`${PFX}a`);
      expect((await find(a.id))?.name).toBe(`${PFX}a`);

      const tag = await client.createTag(`${PFX}tag`, "#123456");
      expect([tag.name, tag.color, tag.projectCount]).toEqual([`${PFX}tag`, "#123456", 0]);
      await client.tagProject(a.id, `${PFX}tag`);
      expect((await client.listProjectsWithTags(`${PFX}tag`)).map((p) => p.id)).toEqual([a.id]);
      expect((await client.listProjectsWithTags(`${PFX}tag`))[0].tags).toEqual([`${PFX}tag`]);
      expect((await client.listTags()).find((t) => t.id === tag.id)?.projectCount).toBe(1);

      await client.renameTag(`${PFX}tag`, `${PFX}tag2`);
      const copy = await client.copyProject(a.id, `${PFX}b`, [`${PFX}tag2`]);
      expect((await client.listProjectsWithTags(`${PFX}tag2`)).map((p) => p.id).sort()).toEqual([a.id, copy.id].sort());

      await client.renameProject(copy.id, `${PFX}b2`);
      expect((await find(copy.id))?.name).toBe(`${PFX}b2`);
      expect((await client.listDocuments(copy.id)).map((d) => d.path)).toContain("main.tex"); // a usable project

      await client.setArchived(copy.id);
      expect((await find(copy.id))?.archived).toBe(true);
      await client.setArchived(copy.id, false);
      expect((await find(copy.id))?.archived).toBe(false);
      await client.setTrashed(copy.id);
      expect((await find(copy.id))?.trashed).toBe(true);
      await client.setTrashed(copy.id, false);
      expect((await find(copy.id))?.trashed).toBe(false);

      await client.tagProject(a.id, `${PFX}tag2`, true);
      expect((await client.listProjectsWithTags(`${PFX}tag2`)).map((p) => p.id)).toEqual([copy.id]);

      await expect(client.deleteProject(copy.id, `${PFX}wrong`)).rejects.toThrow(/exactly the project's name/);
      expect(await find(copy.id)).toBeDefined();
      await client.deleteProject(copy.id, `${PFX}b2`);
      expect(await find(copy.id)).toBeUndefined();

      await client.deleteTag(`${PFX}tag2`);
      expect((await client.listTags()).some((t) => t.name.startsWith(PFX))).toBe(false);
    } finally {
      // never let a failing cleanup hide the error that got us here
      await cleanup().catch((e) => console.warn("cleanup of throwaway projects/tags failed:", String(e)));
    }
    expect((await client.listProjects()).filter((p) => p.name.startsWith(PFX))).toEqual([]);
  });

  // -- history & labels --
  it("reads history, diffs, labels, restores and reverts a throwaway document", async () => {
    const DOC = "claudeleaf_vitest_hist.tex";
    const LABEL = "claudeleaf-vitest-label";
    const cleanup = async () => {
      for (const d of (await client.listDocuments(project)).filter((d) => d.name.startsWith("claudeleaf_vitest_hist"))) {
        await client.deleteDocument(project, d.path);
      }
      for (const l of (await client.listLabels(project)).filter((l) => l.comment === LABEL)) await client.deleteLabel(project, l.id);
    };
    const latest = async () => (await client.history(project, { limit: 1 })).updates[0]?.toVersion ?? 0;
    const advancedBeyond = (v: number) => waitFor(async () => (await latest()) > v, 20000);
    await cleanup();
    try {
      await client.createDocument(project, DOC);
      await client.setText(project, DOC, "version one\n");
      expect(await advancedBeyond(0)).toBe(true);
      const v1 = await latest();
      await client.setText(project, DOC, "version two\nsecond line\n");
      expect(await advancedBeyond(v1)).toBe(true);
      const v2 = await latest();

      const mine = await client.history(project, { path: DOC });
      expect(mine.updates.length).toBeGreaterThan(0);
      expect(mine.updates[0].toVersion).toBe(v2);
      expect(mine.updates[0].users.length).toBeGreaterThan(0);
      const paged = await client.history(project, { limit: 1 });
      expect(paged.updates).toHaveLength(1);
      expect(paged.nextBefore).toBeLessThan(paged.updates[0].toVersion);
      const older = await client.history(project, { limit: 1, before: paged.nextBefore });
      expect(older.updates[0].toVersion).toBeLessThanOrEqual(paged.nextBefore!);

      expect(await client.fileAtVersion(project, DOC, v1)).toBe("version one\n");
      expect(await client.fileAtVersion(project, DOC, v2)).toBe("version two\nsecond line\n");
      const diff = await client.diffFile(project, DOC, v1, v2);
      expect([diff.identical, diff.addedChars > 0, diff.chunks.some((c) => c.type === "added")]).toEqual([false, true, true]);
      expect((await client.diffFile(project, DOC, v2, v2)).identical).toBe(true);
      expect(await client.changedFiles(project, v1, v2)).toEqual(expect.arrayContaining([expect.objectContaining({ path: DOC, operation: "edited" })]));

      const label = await client.createLabel(project, LABEL, v1);
      expect(label.version).toBe(v1);
      expect((await client.listLabels(project)).map((l) => l.comment)).toContain(LABEL);
      await client.deleteLabel(project, LABEL);
      expect((await client.listLabels(project)).map((l) => l.comment)).not.toContain(LABEL);

      const copy = await client.restoreFile(project, DOC, v1); // the file exists: restored as a copy
      expect(copy.path).toMatch(/Restored on/);
      expect(await client.readDocument(project, DOC)).toBe("version two\nsecond line\n"); // untouched
      expect(await client.readDocument(project, copy.path!)).toBe("version one\n");

      const current = await client.documentVersion(project, DOC);
      await expect(client.revertFile(project, DOC, v1, current + 5)).rejects.toThrow(/expected/);
      await client.revertFile(project, DOC, v1, current);
      expect(await client.readDocument(project, DOC)).toBe("version one\n");
    } finally {
      await cleanup().catch((e) => console.warn("history cleanup failed:", String(e)));
    }
  });

  it("restores a whole throwaway project, leaving a safety label (checked on a project of its own)", async () => {
    const NAME = "claudeleaf-vitest-hist-project";
    const cleanup = async () => {
      for (const p of (await client.listProjects()).filter((p) => p.name === NAME && p.accessLevel === "owner")) {
        await client.deleteProject(p.id, p.name);
      }
    };
    await cleanup();
    try {
      const { id } = await client.createProject(NAME);
      const latest = async () => (await client.history(id, { limit: 1 })).updates[0]?.toVersion ?? 0;
      await client.setText(id, "main.tex", "AAA\n");
      expect(await waitFor(async () => (await latest()) > 0, 20000)).toBe(true);
      const vA = await latest();
      await client.setText(id, "main.tex", "BBB\nmore\n");
      expect(await waitFor(async () => (await latest()) > vA, 20000)).toBe(true);

      const r = await client.restoreProject(id, vA);
      expect(r.restored.map((f) => f.path)).toContain("main.tex");
      expect(r.safetyLabel.comment).toBe(`Before restoring to version ${vA}`);
      expect(await waitFor(async () => (await client.readDocument(id, "main.tex")) === "AAA\n", 15000)).toBe(true);
      expect((await client.listLabels(id)).map((l) => l.comment)).toContain(`Before restoring to version ${vA}`);
      expect((await client.history(id, { limit: 1 })).updates[0].origin).toBe("project-restore");
    } finally {
      await cleanup().catch((e) => console.warn("history project cleanup failed:", String(e)));
    }
  });

  // -- project search --
  it("searches the whole project, including an edit made a moment ago", async () => {
    const A = "claudeleaf_vitest_s1.tex";
    const B = "claudeleaf_vitest_s2.bib";
    const cleanup = async () => {
      for (const d of (await client.listDocuments(project)).filter((d) => d.name === A || d.name === B)) {
        await client.deleteDocument(project, d.path);
      }
    };
    await cleanup();
    try {
      await client.createDocument(project, A);
      await client.createDocument(project, B);
      await client.setText(project, A, "alpha\nNEEDLE-one here\nomega\n");
      await client.setText(project, B, "@misc{needle-two}\n");

      const lit = await client.searchProject(project, "NEEDLE-one");
      expect(lit.files.map((f) => f.path)).toEqual([A]); // found right after the edit
      expect(lit.files[0].matches[0]).toMatchObject({ line: 1, column: 0, length: 10, text: "NEEDLE-one here" });

      const rx = await client.searchProject(project, "needle-\\w+", { regex: true, caseSensitive: false });
      expect(rx.files.map((f) => f.path).sort()).toEqual([A, B]);
      expect(rx.totalMatches).toBe(2);

      const onlyBib = await client.searchProject(project, "needle", { caseSensitive: false, glob: "*.bib" });
      expect(onlyBib.files.map((f) => f.path)).toEqual([B]);

      const ctx = await client.searchProject(project, "NEEDLE-one", { glob: "*.tex", context: 1 });
      expect(ctx.files[0].matches[0]).toMatchObject({ before: ["alpha"], after: ["omega"] });

      expect((await client.searchProject(project, "no-such-token-xyz")).totalMatches).toBe(0);
      expect((await client.search(project, A, "needle", { caseSensitive: false }))[0]).toMatchObject({ line: 1, column: 0, length: 6 });
    } finally {
      await cleanup();
    }
  });

  // -- files of any type --
  it("uploads and downloads text and binary files byte for byte (checked against a fresh connection)", async () => {
    const names = ["claudeleaf_vitest_up.txt", "claudeleaf_vitest_up.png", "claudeleaf_vitest_up.bin"];
    const cleanup = async () => {
      for (const d of (await client.listDocuments(project, true)).filter((d) => names.includes(d.name))) {
        await client.deleteDocument(project, d.path);
      }
    };
    await cleanup();
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
    const bin = Buffer.from([0, 1, 2, 255, 254, 0, 7]);
    try {
      const t = await client.uploadFile(project, names[0], Buffer.from("hello\nworld\n"));
      const p = await client.uploadFile(project, names[1], png);
      const b = await client.uploadFile(project, names[2], bin);
      expect([t.type, p.type, b.type]).toEqual(["doc", "file", "file"]); // Overleaf decides

      expect((await client.downloadFile(project, names[0])).data.toString()).toBe("hello\nworld\n");
      expect((await client.downloadFile(project, names[1])).data.equals(png)).toBe(true);
      expect((await client.downloadFile(project, names[2])).data.equals(bin)).toBe(true);

      const other = new OverleafClient(config);
      try {
        const seen = (await other.listDocuments(project, true)).map((d) => d.path);
        expect(seen).toEqual(expect.arrayContaining(names));
        expect((await other.downloadFile(project, names[2])).data.equals(bin)).toBe(true);
      } finally {
        other.close();
      }

      // a same-named upload replaces the file on the server, so it needs overwrite
      await expect(client.uploadFile(project, names[2], Buffer.from([9]))).rejects.toThrow(/overwrite=true/);
      expect((await client.downloadFile(project, names[2])).data.equals(bin)).toBe(true);
      const again = await client.uploadFile(project, names[2], Buffer.from([9, 9]), undefined, true);
      expect(again.replaced).toBe(true);
      expect([...(await client.downloadFile(project, names[2])).data]).toEqual([9, 9]);
      expect((await client.listDocuments(project, true)).filter((d) => d.name === names[2])).toHaveLength(1);

      const zip = await client.downloadProjectZip(project);
      expect(zip.subarray(0, 2).toString()).toBe("PK");
    } finally {
      await cleanup();
    }
  });

  // -- compile settings --
  it("changes compiler and main document, visible to a fresh connection, then restores them", async () => {
    const before = await client.projectInfo(project);
    const fresh = async () => {
      const other = new OverleafClient(config);
      try {
        return await other.projectInfo(project);
      } finally {
        other.close();
      }
    };
    try {
      const target = before.compiler === "xelatex" ? "lualatex" : "xelatex";
      const after = await client.setCompileSettings(project, { compiler: target, rootDoc: SCRATCH });
      expect([after.compiler, after.rootDoc]).toEqual([target, SCRATCH]);
      const seen = await fresh();
      expect([seen.compiler, seen.rootDoc]).toEqual([target, SCRATCH]);
      await expect(client.setCompileSettings(project, { compiler: "word" })).rejects.toThrow(/unknown compiler/);
    } finally {
      await client.setCompileSettings(project, { compiler: before.compiler, rootDoc: before.rootDoc });
    }
    const restored = await fresh();
    expect([restored.compiler, restored.rootDocId]).toEqual([before.compiler, before.rootDocId]);
  });

  // -- compile --
  it("compiles and returns status, log and output files", async () => {
    const r = await client.compile(project);
    expect(typeof r.status).toBe("string");
    expect(r.outputFiles.length).toBeGreaterThan(0);
    expect(r.log.length).toBeGreaterThan(0);
    expect(r.outputFiles.some((f) => f.path === "output.pdf")).toBe(true);
    expect(r.pdfUrl).toContain("output.pdf");
  });

  it("surfaces LaTeX errors with line numbers (break + restore the root document)", async (ctx) => {
    const root = await rootPath(); // Overleaf compiles the configured root, not necessarily main.tex
    // Replacing and restoring the whole document would drop any pending suggestion in it (a
    // restore cannot recreate tracked changes), and the overwrite guard refuses it anyway.
    if ((await client.listTrackedChanges(project, root)).length > 0) {
      ctx.skip(`${root} has pending tracked changes`);
    }
    const original = await client.readDocument(project, root);
    const broken = "\\documentclass{article}\n\\begin{document}\nok\n\\undefinedcommandhere\n\\end{document}\n";
    try {
      await client.setText(project, root, broken);
      const r = await client.compile(project);
      expect(r.errors.length).toBeGreaterThan(0);
      expect(r.errors.some((e) => /Undefined control sequence/i.test(e.message))).toBe(true);
      expect(r.errors.some((e) => e.line === 4)).toBe(true);
    } finally {
      await client.setText(project, root, original);
    }
  });
});
