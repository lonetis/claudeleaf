/** The package version, read from package.json so it cannot drift from what npm publishes. */

import { createRequire } from "node:module";

// `../package.json` resolves from both `src/` (tsx) and `dist/` (published), as package.json sits one level up.
export const version: string = (createRequire(import.meta.url)("../package.json") as { version: string }).version;
