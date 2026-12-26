import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);

// Node arguments that let a child run a TypeScript source entry, or none for a built entry.
// Daemon processes start in the Paseo home, which has no node_modules, so a bare
// `--import tsx` would not resolve there. The loader is handed over as an absolute URL.
export function sourceLoaderExecArgv(entry: string): string[] {
  return entry.endsWith(".ts") ? ["--import", pathToFileURL(require.resolve("tsx")).href] : [];
}
