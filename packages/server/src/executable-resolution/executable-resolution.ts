import { constants as fsConstants, existsSync } from "node:fs";
import { access, stat } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, resolve } from "node:path";
import { LRUCache } from "lru-cache";
import type { ProcessEnvRecord } from "../server/paseo-env.js";
import { execCommand } from "../utils/spawn.js";
import which from "which";
import { windowsExecutableResolution } from "./windows.js";

const PROBE_TIMEOUT_MS = 2000;
const POSITIVE_CACHE_TTL_MS = 30_000;
const NEGATIVE_CACHE_TTL_MS = 15_000;
const MAX_EXECUTABLE_CACHE_ENTRIES = 256;

interface ExecutableCacheEntry {
  name: string;
  value: string | null;
  expiresAtMs: number;
}

interface InFlightExecutableLookup {
  name: string;
  promise: Promise<string | null>;
}

const executableResolutionCache = new LRUCache<string, ExecutableCacheEntry>({
  max: MAX_EXECUTABLE_CACHE_ENTRIES,
});
const executableResolutionInFlight = new Map<string, InFlightExecutableLookup>();
let executableCacheGeneration = 0;

function matchesInvalidationTarget(lookupName: string, normalizedTarget: string): boolean {
  if (lookupName === normalizedTarget) {
    return true;
  }
  if (!hasPathSeparator(normalizedTarget)) {
    return false;
  }
  const targetBase = basename(normalizedTarget);
  if (process.platform === "win32") {
    const lowerBase = targetBase.toLowerCase();
    const lowerLookup = lookupName.toLowerCase();
    return (
      lowerBase === lowerLookup ||
      lowerBase === `${lowerLookup}.exe` ||
      lowerBase === `${lowerLookup}.cmd`
    );
  }
  return targetBase === lookupName;
}

export function invalidateExecutableCache(target?: string): void {
  executableCacheGeneration += 1;
  if (target === undefined) {
    executableResolutionCache.clear();
    executableResolutionInFlight.clear();
    return;
  }
  const normalizedTarget = target.trim();
  for (const [key, entry] of executableResolutionCache.entries()) {
    if (
      entry.value === normalizedTarget ||
      matchesInvalidationTarget(entry.name, normalizedTarget)
    ) {
      executableResolutionCache.delete(key);
    }
  }
  for (const [key, entry] of executableResolutionInFlight.entries()) {
    if (matchesInvalidationTarget(entry.name, normalizedTarget)) {
      executableResolutionInFlight.delete(key);
    }
  }
}

export function isExecutableLaunchFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "EACCES";
}

function resolveWindowsLocalAppData(env: ProcessEnvRecord | undefined): string {
  if (process.platform !== "win32") {
    return "";
  }
  if (env?.LOCALAPPDATA !== undefined) {
    return env.LOCALAPPDATA;
  }
  return process.env.LOCALAPPDATA ?? "";
}

function buildExecutableCacheKey(
  trimmedName: string,
  env: ProcessEnvRecord | undefined,
  probe: boolean,
): string {
  const pathEnv = env?.PATH !== undefined ? env.PATH : (process.env.PATH ?? "");
  const pathExtEnv = env?.PATHEXT !== undefined ? env.PATHEXT : (process.env.PATHEXT ?? "");
  const localAppData = resolveWindowsLocalAppData(env);
  const relativeCwd =
    hasPathSeparator(trimmedName) && !isAbsolute(trimmedName) ? process.cwd() : "";
  return JSON.stringify([
    process.platform,
    trimmedName,
    pathEnv,
    pathExtEnv,
    localAppData,
    probe,
    relativeCwd,
  ]);
}

async function pathExistsAsync(candidate: string): Promise<boolean> {
  try {
    await access(candidate);
    return true;
  } catch {
    return false;
  }
}

function hasPathSeparator(value: string): boolean {
  return value.includes("/") || value.includes("\\");
}

function stripWindowsPathQuotes(entry: string): string {
  return process.platform === "win32" &&
    entry.length >= 2 &&
    entry.startsWith('"') &&
    entry.endsWith('"')
    ? entry.slice(1, -1)
    : entry;
}

function normalizeDirectory(dir: string): string {
  const resolved = resolve(dir);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function extractAbsolutePathDirs(rawPath: string | undefined): string[] {
  if (!rawPath) {
    return [];
  }
  return rawPath
    .split(delimiter)
    .map(stripWindowsPathQuotes)
    .filter((entry) => entry.length > 0 && isAbsolute(entry));
}

async function enumerateCandidates(name: string, env?: ProcessEnvRecord): Promise<string[]> {
  const rawPath = env?.PATH !== undefined ? env.PATH : process.env.PATH;
  const absolutePathDirs = extractAbsolutePathDirs(rawPath);
  if (absolutePathDirs.length === 0) {
    return [];
  }
  const filteredEnv: ProcessEnvRecord = {
    ...(env ?? process.env),
    PATH: absolutePathDirs.join(delimiter),
  };
  const allowedDirs = new Set(absolutePathDirs.map(normalizeDirectory));
  const candidates = await enumerateCandidatesViaLibrary(name, filteredEnv);
  return candidates.filter((candidate) => allowedDirs.has(normalizeDirectory(dirname(candidate))));
}

async function enumerateCandidatesViaLibrary(
  name: string,
  env?: ProcessEnvRecord,
): Promise<string[]> {
  let candidates: string[];
  try {
    candidates = await which(name, { all: true, path: env?.PATH, pathExt: env?.PATHEXT });
  } catch (error) {
    // `which` throws ENOENT when the command is absent from PATH.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }

  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    if (seen.has(candidate)) {
      return false;
    }
    seen.add(candidate);
    return true;
  });
}

export async function probeExecutable(
  executablePath: string,
  options: number | ExecutableResolutionOptions = PROBE_TIMEOUT_MS,
): Promise<boolean> {
  const { probeTimeoutMs: timeoutMs = PROBE_TIMEOUT_MS, env } =
    typeof options === "number" ? { probeTimeoutMs: options } : options;
  try {
    await execCommand(executablePath, ["--version"], {
      baseEnv: env,
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024,
    });
    return true;
  } catch (error) {
    return classifyProbeError(error);
  }
}

function classifyProbeError(error: unknown): boolean {
  const err = error as NodeJS.ErrnoException & {
    killed?: boolean;
  };
  if (err.killed) {
    return true;
  }
  if (typeof err.code === "number") {
    return true;
  }
  if (
    err.code === "ENOENT" ||
    err.code === "EACCES" ||
    err.code === "ENOEXEC" ||
    err.code === "UNKNOWN"
  ) {
    return false;
  }
  return false;
}

/**
 * Check a literal executable path. PATH search is handled by findExecutable().
 */
export function executableExists(
  executablePath: string,
  exists: typeof existsSync = existsSync,
): string | null {
  if (process.platform === "win32") {
    return windowsExecutableResolution.exists(executablePath, { exists });
  }
  return exists(executablePath) ? executablePath : null;
}

// PATH lookup that never runs the candidate, unlike findExecutable which probes
// each one with `--version`. A terminal spawn path cannot afford that probe: it
// would execute the profile command once before the terminal even opens.
// `path` overrides the PATH to search, so a caller can resolve against the
// environment its child process will actually get rather than the daemon's own.
export async function findExecutableWithoutProbing(
  name: string,
  options: { path?: string; cwd: string },
): Promise<string | null> {
  if (!name) {
    return null;
  }
  const path =
    options.path === undefined
      ? undefined
      : options.path
          .split(delimiter)
          .map((entry) => resolve(options.cwd, entry))
          .join(delimiter);
  const candidates = await enumerateCandidatesViaLibrary(name, { PATH: path });
  return candidates[0] ?? null;
}

async function isLocalExecutable(candidate: string): Promise<boolean> {
  try {
    const info = await stat(candidate);
    if (!info.isFile()) return false;
    if (process.platform !== "win32") {
      await access(candidate, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export interface ExecutableResolutionOptions {
  probeTimeoutMs?: number;
  env?: ProcessEnvRecord;
  /** When false, resolves using the same candidate rules (including Windows WinGet fallback) without spawning `--version`. */
  probe?: boolean;
}

async function findExecutableUncached(
  trimmed: string,
  options: { probeTimeoutMs: number; env?: ProcessEnvRecord; probe: boolean },
): Promise<string | null> {
  const { probeTimeoutMs, env, probe } = options;
  const checkCandidate = probe
    ? (command: string, timeout: number) =>
        probeExecutable(command, { probeTimeoutMs: timeout, env })
    : (command: string) => isLocalExecutable(command);

  if (process.platform === "win32") {
    return windowsExecutableResolution.find(trimmed, {
      enumeratePathCandidates: (command) => enumerateCandidates(command, env),
      probeExecutable: checkCandidate,
      exists: pathExistsAsync,
      localAppData: env?.LOCALAPPDATA,
      probeTimeoutMs,
    });
  }

  if (hasPathSeparator(trimmed)) {
    return (await checkCandidate(trimmed, probeTimeoutMs)) ? trimmed : null;
  }

  const candidates = await enumerateCandidates(trimmed, env);
  for (const candidate of candidates) {
    if (await checkCandidate(candidate, probeTimeoutMs)) {
      return candidate;
    }
  }
  return null;
}

export async function findExecutable(
  name: string,
  options: number | ExecutableResolutionOptions = PROBE_TIMEOUT_MS,
): Promise<string | null> {
  const {
    probeTimeoutMs = PROBE_TIMEOUT_MS,
    env,
    probe = true,
  } = typeof options === "number" ? { probeTimeoutMs: options } : options;
  const trimmed = name.trim();
  if (!trimmed) {
    return null;
  }

  const cacheKey = buildExecutableCacheKey(trimmed, env, probe);
  const nowMs = Date.now();
  const cached = executableResolutionCache.get(cacheKey);
  if (cached && nowMs < cached.expiresAtMs) {
    return cached.value;
  }

  const existingInFlight = executableResolutionInFlight.get(cacheKey);
  if (existingInFlight) {
    return existingInFlight.promise;
  }

  const generation = executableCacheGeneration;
  const lookup = findExecutableUncached(trimmed, { probeTimeoutMs, env, probe })
    .then((resolved) => {
      if (generation === executableCacheGeneration) {
        const ttlMs = resolved !== null ? POSITIVE_CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS;
        executableResolutionCache.set(cacheKey, {
          name: trimmed,
          value: resolved,
          expiresAtMs: Date.now() + ttlMs,
        });
      }
      return resolved;
    })
    .finally(() => {
      if (executableResolutionInFlight.get(cacheKey)?.promise === lookup) {
        executableResolutionInFlight.delete(cacheKey);
      }
    });

  executableResolutionInFlight.set(cacheKey, { name: trimmed, promise: lookup });
  return lookup;
}

/** Find a launcher on disk even if it cannot be executed. */
export async function findInstalledExecutable(name: string): Promise<string | null> {
  const command = name.trim();
  if (!command) {
    return null;
  }

  if (process.platform === "win32") {
    return findExecutable(command, { probe: false });
  }

  const candidates = hasPathSeparator(command)
    ? [command]
    : extractAbsolutePathDirs(process.env.PATH).map((directory) => resolve(directory, command));

  for (const candidate of candidates) {
    try {
      if ((await stat(candidate)).isFile()) {
        return candidate;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw error;
      }
    }
  }
  return null;
}

export async function isCommandAvailable(command: string): Promise<boolean> {
  return (await findExecutable(command)) !== null;
}
