import { basename, isAbsolute } from "node:path";
import { LRUCache } from "lru-cache";
import type { ProcessEnvRecord } from "../server/paseo-env.js";

export const POSITIVE_EXECUTABLE_CACHE_TTL_MS = 30_000;
export const NEGATIVE_EXECUTABLE_CACHE_TTL_MS = 15_000;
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

function hasPathSeparator(value: string): boolean {
  return value.includes("/") || value.includes("\\");
}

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

export function isExecutableLaunchFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "EACCES";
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

export function readEnvValue(
  env: ProcessEnvRecord | undefined,
  key: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (!env) {
    return undefined;
  }
  if (env[key] !== undefined) {
    return env[key];
  }
  if (platform !== "win32") {
    return undefined;
  }
  const targetLower = key.toLowerCase();
  let matched: string | undefined;
  for (const [candidateKey, value] of Object.entries(env)) {
    if (candidateKey.toLowerCase() === targetLower && value !== undefined) {
      matched = value;
    }
  }
  return matched;
}

function resolveWindowsLocalAppData(env: ProcessEnvRecord | undefined): string {
  if (process.platform !== "win32") {
    return "";
  }
  return readEnvValue(env, "LOCALAPPDATA") ?? process.env.LOCALAPPDATA ?? "";
}

export function buildExecutableCacheKey(
  trimmedName: string,
  env: ProcessEnvRecord | undefined,
  probe: boolean,
  fallbackDirs: readonly string[] = [],
): string {
  const pathEnv = readEnvValue(env, "PATH") ?? process.env.PATH ?? "";
  const pathExtEnv = readEnvValue(env, "PATHEXT") ?? process.env.PATHEXT ?? "";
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
    fallbackDirs,
  ]);
}

export async function getCachedOrInFlightExecutable(
  cacheKey: string,
  trimmedName: string,
  resolveUncached: () => Promise<string | null>,
  validatePositiveHit?: (resolvedPath: string) => Promise<boolean>,
): Promise<string | null> {
  const nowMs = Date.now();
  const cached = executableResolutionCache.get(cacheKey);
  if (cached && nowMs < cached.expiresAtMs) {
    if (cached.value === null || !validatePositiveHit) {
      return cached.value;
    }
    if (await validatePositiveHit(cached.value)) {
      return cached.value;
    }
    if (executableResolutionCache.get(cacheKey) === cached) {
      executableResolutionCache.delete(cacheKey);
    }
  }

  const existingInFlight = executableResolutionInFlight.get(cacheKey);
  if (existingInFlight) {
    return existingInFlight.promise;
  }

  const generation = executableCacheGeneration;
  const lookup = resolveUncached()
    .then((resolved) => {
      if (generation === executableCacheGeneration) {
        const ttlMs =
          resolved !== null ? POSITIVE_EXECUTABLE_CACHE_TTL_MS : NEGATIVE_EXECUTABLE_CACHE_TTL_MS;
        executableResolutionCache.set(cacheKey, {
          name: trimmedName,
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

  executableResolutionInFlight.set(cacheKey, { name: trimmedName, promise: lookup });
  return lookup;
}
