import { existsSync } from "node:fs";
import * as nodeModule from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePaseoHome } from "./paseo-home.js";

export type CompileCacheRuntime = Partial<
  Pick<typeof nodeModule, "enableCompileCache" | "flushCompileCache">
>;

// Long enough for a client that connects at ready to get its first answers: writing a cold
// cache blocks the event loop for about 200 ms.
const FLUSH_DELAY_MS = 10_000;

/**
 * Keeps this process's compiled JavaScript in `<paseoHome>/cache/compile`. Only modules loaded
 * after the call are cached, so call it before a dynamic import of the program.
 *
 * Set through the API rather than NODE_COMPILE_CACHE, which agents and other child processes
 * would inherit.
 */
export function enableCompileCache(
  env: NodeJS.ProcessEnv,
  runtime: CompileCacheRuntime = nodeModule,
  options: { platform?: NodeJS.Platform } = {},
): void {
  if (isExcludedPlatform(options.platform)) return;

  // Node keys the cache by file path, and an AppImage mounts at a new path on every launch: the
  // cache would grow each time and never be read.
  if (isRunningFromAppImageMount()) return;

  const paseoHome = resolvePaseoHome(env);
  // Read-only commands must leave no home behind, and the daemon creates it owner-only.
  if (!existsSync(paseoHome)) return;
  // Reports an unwritable directory in its result instead of throwing.
  runtime.enableCompileCache?.(path.join(paseoHome, "cache", "compile"));
}

// On Windows (NTFS, Microsoft Defender) the cache costs more than it saves: Defender scans its
// thousands of files on every warm start, and writing them the first time froze the daemon for
// seconds.
function isExcludedPlatform(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32";
}

// Read from the program's own path: the daemon's environment is stripped of APPDIR and APPIMAGE.
function isRunningFromAppImageMount(): boolean {
  return fileURLToPath(import.meta.url).includes(`${path.sep}.mount_`);
}

/**
 * Node writes the cache when a process exits normally. A daemon that is killed never does, so it
 * writes once it has settled.
 */
export function flushCompileCacheAfterReady(
  runtime: CompileCacheRuntime = nodeModule,
  options: { platform?: NodeJS.Platform } = {},
): void {
  // A NODE_COMPILE_CACHE from the shell has a cache on without Paseo; writing it would still stall.
  if (isExcludedPlatform(options.platform)) return;
  setTimeout(() => {
    try {
      runtime.flushCompileCache?.();
    } catch {
      // A missing cache only costs the next start some compile time.
    }
  }, FLUSH_DELAY_MS).unref();
}
