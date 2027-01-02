import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import {
  TerminalWorkerRuntimeError,
  type WorkerRuntimePackage,
} from "../../terminal-worker-runtime.js";

export interface ResolveNodePtyRuntimePackageOptions {
  /** Override the `node-pty` package directory instead of resolving installed dependencies. */
  directory?: string;
  /** Module URL or file path to anchor `node-pty/package.json` resolution from. */
  resolveFrom?: string;
  platform?: NodeJS.Platform;
  arch?: string;
}

function resolveInstalledNodePtyDirectory(resolveFrom?: string): string {
  // Resolve via `package.json` only (never import `node-pty`), and keep any `app.asar` path
  // intact instead of rewriting to `app.asar.unpacked`: Electron keeps `package.json` and `lib/`
  // inside `app.asar` while its `fs` transparently serves both packed files and unpacked native
  // binaries when staging copies with plain `fs`.
  const require = createRequire(resolveFrom ?? import.meta.url);
  try {
    return path.dirname(require.resolve("node-pty/package.json"));
  } catch (error) {
    throw new TerminalWorkerRuntimeError(
      `Cannot resolve node-pty package: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

/**
 * Resolves `node-pty` and selects the files the staged terminal worker needs without loading
 * the `node-pty` module itself.
 */
export function resolveNodePtyRuntimePackage(
  options: ResolveNodePtyRuntimePackageOptions = {},
): WorkerRuntimePackage {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const directory = options.directory ?? resolveInstalledNodePtyDirectory(options.resolveFrom);
  const native = [
    path.join("build", "Release"),
    path.join("prebuilds", `${platform}-${arch}`),
  ].filter((relative) => existsSync(path.join(directory, relative)));
  if (native.length === 0) {
    throw new TerminalWorkerRuntimeError(
      `node-pty at ${directory} has no native build for ${platform}-${arch}`,
    );
  }
  return {
    name: "node-pty",
    directory,
    paths: ["package.json", "lib", ...native],
  };
}
