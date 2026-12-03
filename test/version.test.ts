import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import * as sdk from "../src/index.js";
import { version } from "../src/version.js";

const pkg = JSON.parse(
  fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"),
) as { version: string };

describe("version", () => {
  it("is the package.json version, exported from the SDK", () => {
    expect(version).toBe(pkg.version);
    expect(sdk.version).toBe(pkg.version);
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("the SDK exports the main entry points and the compiler list", () => {
    for (const name of ["OverleafClient", "ProjectSession", "Config", "COMPILERS", "EditConflictError"]) {
      expect(sdk, name).toHaveProperty(name);
    }
    expect([...sdk.COMPILERS]).toEqual(["pdflatex", "latex", "xelatex", "lualatex"]);
  });
});
