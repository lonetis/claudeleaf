import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";

import { loadCachedCookies, validateCookies } from "../src/auth.js";
import { OverleafClient } from "../src/client.js";
import { Config } from "../src/config.js";
import { resolveTestProject } from "./liveProject.js";

const config = Config.fromEnv();
const cookies = loadCachedCookies(config);
const hasSession = cookies !== null && (await validateCookies(config, cookies));

const testProject = hasSession ? await resolveTestProject(config) : null;
const SCRATCH = "claudeleaf_mcp_vitest.tex";
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function toolText(res: { content: unknown }): string {
  const content = res.content as { type: string; text?: string }[];
  return content
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("\n");
}

describe.skipIf(!testProject)("mcp e2e", () => {
  let client: OverleafClient;
  let project: string;
  let downloadDir: string;

  beforeAll(async () => {
    downloadDir = await fs.mkdtemp(path.join(os.tmpdir(), "claudeleaf-e2e-"));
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

  it("drives the server over stdio like Claude does", async () => {
    // Launch the server exactly as it is deployed (via tsx for tests / node dist in prod).
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", path.join(repoRoot, "src", "cli.ts"), "mcp"],
      env: { ...process.env, CLAUDELEAF_DOWNLOAD_DIR: downloadDir } as Record<string, string>,
      cwd: repoRoot,
    });
    const mcp = new Client({ name: "test", version: "1.0.0" });
    onTestFinished(() => fs.rm(downloadDir, { recursive: true, force: true }));
    await mcp.connect(transport);
    try {
      const tools = await mcp.listTools();
      const names = new Set(tools.tools.map((t) => t.name));
      expect(names.has("overleaf_list_projects")).toBe(true);
      expect(names.has("overleaf_read_document")).toBe(true);
      expect(names.has("overleaf_append_text")).toBe(true);
      expect(names.has("overleaf_compile")).toBe(true);

      const listed = await mcp.callTool({ name: "overleaf_list_projects", arguments: {} });
      expect(toolText(listed as { content: unknown })).toContain(project);

      await mcp.callTool({
        name: "overleaf_append_text",
        arguments: { project, path: SCRATCH, text: "MCP-E2E-MARKER\n" },
      });
      const readBack = await mcp.callTool({
        name: "overleaf_read_document",
        arguments: { project, path: SCRATCH },
      });
      const read = JSON.parse(toolText(readBack as { content: unknown }));
      expect(read.text).toContain("MCP-E2E-MARKER");
      expect(typeof read.version).toBe("number");
      expect(read.totalLines).toBeGreaterThan(0);

      // optimistic locking: a stale version is refused (and nothing is written), the current one passes
      const stale = await mcp.callTool({
        name: "overleaf_append_text",
        arguments: { project, path: SCRATCH, text: "STALE-WRITE\n", expectedVersion: read.version - 1 },
      });
      expect(stale.isError).toBe(true);
      expect(toolText(stale as { content: unknown })).toMatch(/expected/);
      const fresh = await mcp.callTool({
        name: "overleaf_append_text",
        arguments: { project, path: SCRATCH, text: "FRESH-WRITE\n", expectedVersion: read.version },
      });
      expect(fresh.isError).toBeFalsy();
      const after = JSON.parse(toolText(fresh as { content: unknown }));
      expect(after.version).toBeGreaterThan(read.version);
      const final = JSON.parse(
        toolText(await mcp.callTool({ name: "overleaf_read_document", arguments: { project, path: SCRATCH } }) as { content: unknown }),
      );
      expect(final.text).toContain("FRESH-WRITE");
      expect(final.text).not.toContain("STALE-WRITE");

      // uploading (base64 and a local file), downloading, overwrite protection
      const up = async (args: Record<string, unknown>) => mcp.callTool({ name: "overleaf_upload_file", arguments: { project, ...args } });
      const UP = "claudeleaf_mcp_vitest_up.bin";
      const localSrc = path.join(downloadDir, "local-source.bin");
      await fs.writeFile(localSrc, Buffer.from([5, 4, 3, 2, 1]));
      try {
        const viaB64 = JSON.parse(toolText(await up({ name: UP, contentBase64: Buffer.from([1, 2, 3]).toString("base64") }) as { content: unknown }));
        expect([viaB64.ok, viaB64.type, viaB64.bytes]).toEqual([true, "file", 3]);
        expect((await up({ name: UP, contentBase64: "AQ==" })).isError).toBe(true); // exists, no overwrite
        expect((await up({ localPath: localSrc, name: UP, overwrite: true })).isError).toBeFalsy();
        expect((await up({ name: UP })).isError).toBe(true); // neither source given
        const dl = JSON.parse(toolText(await mcp.callTool({ name: "overleaf_download_file", arguments: { project, path: UP, saveAs: "e2e/up.bin" } }) as { content: unknown }));
        expect([...(await fs.readFile(dl.path))]).toEqual([5, 4, 3, 2, 1]);
        const zip = JSON.parse(toolText(await mcp.callTool({ name: "overleaf_download_project", arguments: { project, saveAs: "e2e/p.zip" } }) as { content: unknown }));
        expect((await fs.readFile(zip.path)).subarray(0, 2).toString()).toBe("PK");
      } finally {
        await client.deleteDocument(project, UP).catch(() => undefined);
      }

      // tags: the tool exists, filtering by an unknown tag explains what is available
      expect(names.has("overleaf_list_tags")).toBe(true);
      expect(Array.isArray(JSON.parse(toolText(await mcp.callTool({ name: "overleaf_list_tags", arguments: {} }) as { content: unknown })))).toBe(true);
      const unknownTag = await mcp.callTool({ name: "overleaf_list_projects", arguments: { tag: "claudeleaf-no-such-tag" } });
      expect(unknownTag.isError).toBe(true);
      expect(toolText(unknownTag as { content: unknown })).toMatch(/available:/);
      const wrongName = await mcp.callTool({ name: "overleaf_delete_project", arguments: { project, confirmName: "definitely not its name" } });
      expect(wrongName.isError).toBe(true); // the safeguard holds over MCP too

      // history: listing works, and a whole-project restore is refused without confirm=true
      const hist = JSON.parse(toolText(await mcp.callTool({ name: "overleaf_history_list", arguments: { project, limit: 2 } }) as { content: unknown }));
      expect(hist.updates.length).toBeGreaterThan(0);
      expect(hist.updates[0]).toHaveProperty("toVersion");
      const noConfirm = await mcp.callTool({ name: "overleaf_history_restore_project", arguments: { project, version: 0, confirm: false } });
      expect(noConfirm.isError).toBe(true);
      expect((await mcp.callTool({ name: "overleaf_label_list", arguments: { project } })).isError).toBeFalsy();

      // project-wide search
      const found = JSON.parse(toolText(await mcp.callTool({
        name: "overleaf_search_project",
        arguments: { project, query: "FRESH-WRITE", glob: "*.tex" },
      }) as { content: unknown }));
      expect(found.files.map((f: { path: string }) => f.path)).toContain(SCRATCH);
      expect(found.totalMatches).toBeGreaterThan(0);
      const badRegex = await mcp.callTool({ name: "overleaf_search_project", arguments: { project, query: "(", regex: true } });
      expect(badRegex.isError).toBe(true);

      // line-range reading and the outline
      const lines = JSON.parse(
        toolText(await mcp.callTool({ name: "overleaf_read_lines", arguments: { project, path: SCRATCH, startLine: 0, endLine: 0 } }) as { content: unknown }),
      );
      expect(lines.endLine).toBe(0);
      expect(lines.totalLines).toBe(final.totalLines);

      const compiled = await mcp.callTool({ name: "overleaf_compile", arguments: { project } });
      const compileText = toolText(compiled as { content: unknown });
      expect(compileText).toContain('"status"');
      expect(JSON.parse(compileText)).toHaveProperty("success");
      expect(JSON.parse(compileText)).toHaveProperty("badBoxes");

      // seeing the result: the page comes back as an image
      const rendered = (await mcp.callTool({ name: "overleaf_render_pdf", arguments: { project, pages: "1", dpi: 60 } })) as {
        content: { type: string; data?: string; mimeType?: string; text?: string }[];
      };
      const image = rendered.content.find((c) => c.type === "image");
      expect(image?.mimeType).toBe("image/png");
      expect(Buffer.from(image!.data!, "base64").subarray(1, 4).toString()).toBe("PNG");
      expect(JSON.parse(rendered.content[0].text!).totalPages).toBeGreaterThan(0);

      // saving a build output: confined to the download directory, no silent overwrite
      const saved = JSON.parse(toolText(await mcp.callTool({
        name: "overleaf_download_output",
        arguments: { project, file: "output.pdf", saveAs: "e2e/out.pdf" },
      }) as { content: unknown }));
      expect(saved.path).toBe(path.join(downloadDir, "e2e", "out.pdf"));
      expect((await fs.readFile(saved.path)).subarray(0, 4).toString()).toBe("%PDF");
      const again = await mcp.callTool({ name: "overleaf_download_output", arguments: { project, saveAs: "e2e/out.pdf" } });
      expect(again.isError).toBe(true);
      const escape = await mcp.callTool({ name: "overleaf_download_output", arguments: { project, saveAs: "../escape.pdf" } });
      expect(escape.isError).toBe(true);
    } finally {
      await mcp.close();
    }
  });
});
