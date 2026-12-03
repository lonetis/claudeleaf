/**
 * Saving files fetched from Overleaf to the local disk. Writes are confined to the download
 * directory (`Config.downloadDir`), so an agent cannot overwrite arbitrary files on the machine
 * through a crafted `saveAs` path, and an existing file is only replaced when asked for.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { Config } from "./config.js";
import { ClaudeleafError } from "./errors.js";

/** Resolve `saveAs` (relative to the download directory) and refuse anything that escapes it. */
export function resolveDownloadPath(config: Config, saveAs: string): string {
  const rel = saveAs.trim();
  if (!rel) throw new ClaudeleafError("saveAs must not be empty");
  if (path.isAbsolute(rel)) {
    throw new ClaudeleafError(`saveAs must be relative to the download directory (${config.downloadDir})`);
  }
  const root = path.resolve(config.downloadDir);
  const target = path.resolve(root, rel);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new ClaudeleafError(`saveAs ${saveAs} points outside the download directory (${root})`);
  }
  if (target === root) throw new ClaudeleafError("saveAs must name a file, not the download directory itself");
  return target;
}

/** Write `data` under the download directory and return the absolute path written. */
export async function saveDownload(
  config: Config,
  saveAs: string,
  data: Uint8Array,
  overwrite = false,
): Promise<string> {
  const target = resolveDownloadPath(config, saveAs);
  await fs.mkdir(path.dirname(target), { recursive: true });
  try {
    await fs.writeFile(target, data, { flag: overwrite ? "w" : "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") {
      throw new ClaudeleafError(`${target} already exists; pass overwrite=true to replace it`);
    }
    throw e;
  }
  return target;
}

/** Overleaf rejects files above this size, so refuse early with a clear message. */
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

const MIME: Record<string, string> = {
  tex: "text/x-tex", bib: "text/x-bibtex", txt: "text/plain", md: "text/markdown", csv: "text/csv",
  json: "application/json", pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  gif: "image/gif", svg: "image/svg+xml", eps: "application/postscript", zip: "application/zip",
};

export function mimeFor(fileName: string): string {
  return MIME[path.extname(fileName).slice(1).toLowerCase()] ?? "application/octet-stream";
}

/**
 * Read a local file to upload. Any readable path is allowed: reading it is the user's decision,
 * taken when they approve the tool call. Only the size is checked.
 */
export async function readLocalFile(localPath: string): Promise<Buffer> {
  const p = localPath.startsWith("~/") ? path.join(os.homedir(), localPath.slice(2)) : localPath;
  let st;
  try {
    st = await fs.stat(p);
  } catch (e) {
    throw new ClaudeleafError(`cannot read ${localPath}: ${(e as NodeJS.ErrnoException).code ?? String(e)}`);
  }
  if (!st.isFile()) throw new ClaudeleafError(`${localPath} is not a regular file`);
  if (st.size > MAX_UPLOAD_BYTES) {
    throw new ClaudeleafError(`${localPath} is ${st.size} bytes; Overleaf accepts at most ${MAX_UPLOAD_BYTES}`);
  }
  return fs.readFile(p);
}
