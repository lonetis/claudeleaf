/**
 * Saving files fetched from Overleaf to the local disk. Writes are confined to the download
 * directory (`Config.downloadDir`), so an agent cannot overwrite arbitrary files on the machine
 * through a crafted `saveAs` path, and an existing file is only replaced when asked for.
 */

import fs from "node:fs/promises";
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
