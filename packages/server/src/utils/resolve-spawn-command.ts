import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, isAbsolute, sep } from "node:path";
import pLimit from "p-limit";
import type { Logger } from "pino";

// How long a resolved path is used before PATH is searched again in the background. It bounds
// how long a moved or newly shadowed binary keeps being started from its old location.
const RESOLUTION_TTL_MS = 10_000;

// Candidate checks run on libuv's threadpool (four workers by default). A PATH entry on a hung
// network mount blocks its worker, so all searches together never hold more than this many.
const MAX_CONCURRENT_CANDIDATE_CHECKS = 2;

// Errors for which a native PATH search moves on to the next entry.
const CANDIDATE_MISS_CODES = new Set([
  "ENOENT",
  "ENOTDIR",
  "EACCES",
  "EPERM",
  "ELOOP",
  "ENAMETOOLONG",
  "ESTALE",
  "ENODEV",
  "ETIMEDOUT",
]);

export type SpawnCommandResolutionLogger = Pick<Logger, "warn">;
export type IsExecutableCandidate = (candidate: string) => Promise<boolean>;

export interface ConfigureSpawnCommandResolutionOptions {
  logger?: SpawnCommandResolutionLogger;
  /** Replaces the filesystem check, for tests. */
  isExecutable?: IsExecutableCandidate;
}

interface Resolution {
  path: string | null;
  resolvedAtMs: number;
}

interface RefreshRequest {
  key: string;
  command: string;
  pathValue: string;
  nowMs: number;
}

const resolutions = new Map<string, Resolution>();
const refreshes = new Map<string, Promise<void>>();
const candidateCheckLimit = pLimit(MAX_CONCURRENT_CANDIDATE_CHECKS);
let logger: SpawnCommandResolutionLogger | undefined;
let isExecutable: IsExecutableCandidate = isExecutableFile;

/** Sets where unexpected search failures are reported. The daemon calls this at startup. */
export function configureSpawnCommandResolution(
  options: ConfigureSpawnCommandResolutionOptions,
): void {
  logger = options.logger;
  isExecutable = options.isExecutable ?? isExecutableFile;
}

export interface ResolveSpawnCommandOptions {
  command: string;
  pathValue: string | undefined;
  platform?: NodeJS.Platform;
  nowMs?: number;
}

/**
 * Returns the absolute path of a bare command name when it is known, so the spawn does not
 * search PATH, and otherwise the command unchanged.
 *
 * On macOS libuv searches PATH itself by calling posix_spawn once per directory until one
 * succeeds. Each miss creates and tears down a kernel process while the calling thread waits,
 * and that thread is the event loop. With a few hundred PATH entries one `git` spawn blocks the
 * loop for 20 to 150 ms, and the daemon runs several Git commands per second. Linux with
 * posix_spawn blocks the loop the same way.
 *
 * Lookups are asynchronous: the first spawn of a command searches PATH as before while the
 * resolution runs, and later spawns use its result. A resolution older than the TTL is still
 * used while a fresh one runs.
 *
 * Never resolves on Windows (the spawn wrapper owns PATHEXT and command shims), names with a path
 * separator, or a PATH with an empty or relative entry before the match (those resolve against
 * the child's cwd).
 */
export function resolveSpawnCommand(options: ResolveSpawnCommandOptions): string {
  const { command, pathValue } = options;
  const platform = options.platform ?? process.platform;
  if (platform === "win32" || !command || command.includes("/") || !pathValue) {
    return command;
  }
  const nowMs = options.nowMs ?? Date.now();
  const key = resolutionKey(command, pathValue);
  const resolution = resolutions.get(key);
  if (!resolution || nowMs - resolution.resolvedAtMs >= RESOLUTION_TTL_MS) {
    startRefresh({ key, command, pathValue, nowMs });
  }
  return resolution?.path ?? command;
}

export interface InvalidateSpawnCommandResolutionOptions {
  command: string;
  pathValue: string | undefined;
}

/** Discard a path that failed to spawn and refresh the resolution in the background. */
export function invalidateSpawnCommandResolution(
  options: InvalidateSpawnCommandResolutionOptions,
): void {
  const { command, pathValue } = options;
  if (!pathValue) return;
  const key = resolutionKey(command, pathValue);
  resolutions.delete(key);
  startRefresh({ key, command, pathValue, nowMs: Date.now() });
}

function resolutionKey(command: string, pathValue: string): string {
  return `${pathValue}\0${command}`;
}

/** Resolves once every PATH search started so far has finished. */
export async function settleSpawnCommandResolutions(): Promise<void> {
  await Promise.all(refreshes.values());
}

export function clearSpawnCommandResolutions(): void {
  resolutions.clear();
}

function startRefresh(request: RefreshRequest): void {
  if (refreshes.has(request.key)) return;
  // The background-task boundary: an unexpected failure is reported here, and spawns fall back
  // to the native PATH search until a later refresh succeeds.
  const refreshing = refresh(request).catch((error: unknown) => {
    resolutions.delete(request.key);
    reportRefreshFailure(request.command, error);
  });
  refreshes.set(request.key, refreshing);
}

async function refresh(request: RefreshRequest): Promise<void> {
  try {
    const path = await searchPath(request.command, request.pathValue);
    resolutions.set(request.key, { path, resolvedAtMs: request.nowMs });
  } finally {
    refreshes.delete(request.key);
  }
}

function reportRefreshFailure(command: string, error: unknown): void {
  if (logger) {
    logger.warn({ err: error, command }, "Failed to resolve spawn command from PATH");
    return;
  }
  process.emitWarning(error instanceof Error ? error : String(error), {
    type: "SpawnCommandResolutionWarning",
    detail: `Failed to resolve ${command} from PATH`,
  });
}

async function searchPath(command: string, pathValue: string): Promise<string | null> {
  // Check entries in order and stop at the first executable, like the native search.
  for (const directory of pathValue.split(delimiter)) {
    if (!directory || !isAbsolute(directory)) {
      return null;
    }
    // Append without normalizing: in `a/link/../bin` the kernel follows the symlink before `..`,
    // while path.join would collapse the entry to `a/bin`.
    const candidate = directory.endsWith(sep) ? directory + command : directory + sep + command;
    if (await candidateCheckLimit(() => isExecutable(candidate))) {
      return candidate;
    }
  }
  return null;
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    // Most entries miss, and for those access fails in a single call.
    await access(candidate, constants.X_OK);
    return (await stat(candidate)).isFile();
  } catch (error) {
    if (isCandidateMiss(error)) {
      return false;
    }
    throw error;
  }
}

function isCandidateMiss(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    CANDIDATE_MISS_CODES.has(error.code)
  );
}
