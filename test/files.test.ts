import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Config } from "../src/config.js";
import { MAX_UPLOAD_BYTES, mimeFor, readLocalFile, resolveDownloadPath, saveDownload } from "../src/files.js";

describe("download directory", () => {
  let dir: string;
  let saved: string | undefined;
  const config = () => new Config();

  beforeEach(async () => {
    saved = process.env.CLAUDELEAF_DOWNLOAD_DIR;
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "claudeleaf-dl-"));
    process.env.CLAUDELEAF_DOWNLOAD_DIR = dir;
  });

  afterEach(async () => {
    if (saved === undefined) delete process.env.CLAUDELEAF_DOWNLOAD_DIR;
    else process.env.CLAUDELEAF_DOWNLOAD_DIR = saved;
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("defaults to ~/.claudeleaf/downloads", () => {
    delete process.env.CLAUDELEAF_DOWNLOAD_DIR;
    expect(config().downloadDir).toBe(path.join(config().home, "downloads"));
  });

  it("resolves relative paths inside the directory", () => {
    expect(resolveDownloadPath(config(), "proj/output.pdf")).toBe(path.join(dir, "proj", "output.pdf"));
  });

  it("refuses absolute paths, traversal, empty names and the directory itself", () => {
    for (const bad of ["/etc/passwd", "../escape.pdf", "a/../../escape.pdf", "", "  ", ".", "a/.."]) {
      expect(() => resolveDownloadPath(config(), bad), bad).toThrow();
    }
  });

  it("writes the file (creating folders) and returns its path", async () => {
    const p = await saveDownload(config(), "a/b/out.bin", new Uint8Array([1, 2, 3]));
    expect(p).toBe(path.join(dir, "a", "b", "out.bin"));
    expect([...(await fs.readFile(p))]).toEqual([1, 2, 3]);
  });

  it("does not replace an existing file unless overwrite is set", async () => {
    await saveDownload(config(), "out.bin", new Uint8Array([1]));
    await expect(saveDownload(config(), "out.bin", new Uint8Array([2]))).rejects.toThrow(/overwrite=true/);
    expect([...(await fs.readFile(path.join(dir, "out.bin")))]).toEqual([1]);
    await saveDownload(config(), "out.bin", new Uint8Array([2]), true);
    expect([...(await fs.readFile(path.join(dir, "out.bin")))]).toEqual([2]);
  });
});

describe("reading files to upload", () => {
  it("reads any readable file (the user approves the tool call, not a directory list)", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "claudeleaf-up-"));
    try {
      const f = path.join(dir, "fig.bin");
      await fs.writeFile(f, Buffer.from([0, 1, 2, 255]));
      expect([...(await readLocalFile(f))]).toEqual([0, 1, 2, 255]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects missing paths and directories with a clear error", async () => {
    await expect(readLocalFile("/nonexistent/claudeleaf.png")).rejects.toThrow(/cannot read/);
    await expect(readLocalFile(os.tmpdir())).rejects.toThrow(/not a regular file/);
  });

  it("knows the usual mime types and falls back to octet-stream", () => {
    expect(mimeFor("a.PNG")).toBe("image/png");
    expect(mimeFor("refs.bib")).toBe("text/x-bibtex");
    expect(mimeFor("data.weird")).toBe("application/octet-stream");
    expect(MAX_UPLOAD_BYTES).toBe(50 * 1024 * 1024);
  });
});
