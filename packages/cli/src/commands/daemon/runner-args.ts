import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);

// The daemon starts in the Paseo home, so a bare `--import tsx` would be resolved from a
// directory with no node_modules. Hand Node the loader as an absolute URL instead.
export function daemonRunnerArgs(entry: string): string[] {
  return entry.endsWith(".ts")
    ? ["--import", pathToFileURL(require.resolve("tsx")).href, entry]
    : [entry];
}
