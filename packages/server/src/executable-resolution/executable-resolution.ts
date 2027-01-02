import { constants as fsConstants, existsSync } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import type { ProcessEnvRecord } from "../server/paseo-env.js";
import { execCommand } from "../utils/spawn.js";
import { windowsPathEntries } from "@getpaseo/plugin/internal/windows-command";
import which from "which";
import {
  buildExecutableCacheKey,
  getCachedOrInFlightExecutable,
  invalidateExecutableCache,
  isExecutableLaunchFailure,
  readEnvValue,
} from "./cache.js";
import { windowsExecutableResolution } from "./windows.js";

export { invalidateExecutableCache, isExecutableLaunchFailure };

const PROBE_TIMEOUT_MS = 2000;
const DEFAULT_WINDOWS_PATHEXT = ".COM;.EXE;.BAT;.CMD";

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

function normalizeDirectory(dir: string): string {
  const resolved = resolve(dir);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function extractAbsolutePathDirs(rawPath: string | undefined): string[] {
  if (!rawPath) {
    return [];
  }
  const entries =
    process.platform === "win32" ? [...windowsPathEntries(rawPath)] : rawPath.split(delimiter);
  return entries.filter(isAbsolute);
}

function uniqueAbsolutePathDirs(rawPath: string | undefined): string[] {
  const seenDirs = new Set<string>();
  const uniqueDirs: string[] = [];
  for (const dir of extractAbsolutePathDirs(rawPath)) {
    const normalizedDir = normalizeDirectory(dir);
    if (seenDirs.has(normalizedDir)) {
      continue;
    }
    seenDirs.add(normalizedDir);
    uniqueDirs.push(dir);
  }
  return uniqueDirs;
}

async function enumerateCandidates(name: string, env?: ProcessEnvRecord): Promise<string[]> {
  const rawPath = readEnvValue(env, "PATH") ?? process.env.PATH;
  const absolutePathDirs = extractAbsolutePathDirs(rawPath);
  if (absolutePathDirs.length === 0) {
    return [];
  }
  const filteredEnv: ProcessEnvRecord = {
    ...(env ?? process.env),
    PATH: absolutePathDirs.join(delimiter),
    PATHEXT: readEnvValue(env, "PATHEXT") ?? process.env.PATHEXT,
  };
  if (process.platform === "win32") {
    // On Windows, `which` prepends process.cwd() and re-splits PATH on every semicolon
    // even inside quotes. Query each deduplicated directory directly so `which` only
    // expands PATHEXT while keeping the original PATH order.
    const matches: string[] = [];
    for (const dir of uniqueAbsolutePathDirs(rawPath)) {
      const normalizedDir = normalizeDirectory(dir);
      const found = await enumerateCandidatesViaLibrary(join(dir, name), filteredEnv);
      matches.push(...found.filter((file) => normalizeDirectory(dirname(file)) === normalizedDir));
    }
    return matches;
  }
  return enumerateCandidatesViaLibrary(name, filteredEnv);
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
    const err = error as NodeJS.ErrnoException & { killed?: boolean };
    if (err.killed || typeof err.code === "number") {
      return true;
    }
    // Resource exhaustion can prevent spawning even an installed CLI.
    switch (err.code) {
      case "EMFILE":
      case "ENFILE":
      case "EAGAIN":
      case "ENOMEM":
        return isLocalExecutable(executablePath);
      default:
        return false;
    }
  }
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
  /** Absolute directories checked in order when a bare command name is missing from PATH. */
  fallbackDirs?: readonly string[];
  /** When false, resolves using the same candidate rules (including Windows WinGet fallback) without spawning `--version`. */
  probe?: boolean;
}

function normalizeFallbackDirs(fallbackDirs: readonly string[] | undefined): string[] {
  if (!fallbackDirs?.length) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const dir of fallbackDirs) {
    const trimmed = dir.trim();
    if (!trimmed || !isAbsolute(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

async function findExecutableUncached(
  trimmed: string,
  options: {
    probeTimeoutMs: number;
    env?: ProcessEnvRecord;
    fallbackDirs: readonly string[];
    probe: boolean;
  },
): Promise<string | null> {
  const { probeTimeoutMs, env, fallbackDirs, probe } = options;
  const checkCandidate = probe
    ? (command: string, timeout: number) =>
        probeExecutable(command, { probeTimeoutMs: timeout, env })
    : (command: string) => isLocalExecutable(command);

  if (process.platform === "win32") {
    return windowsExecutableResolution.find(trimmed, {
      enumeratePathCandidates: (command) => enumerateCandidates(command, env),
      probeExecutable: checkCandidate,
      exists: pathExistsAsync,
      localAppData: readEnvValue(env, "LOCALAPPDATA"),
      fallbackDirs,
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
  for (const dir of fallbackDirs) {
    const candidate = join(dir, trimmed);
    if (await checkCandidate(candidate, probeTimeoutMs)) {
      return candidate;
    }
  }
  return null;
}

// A user can install a tool or change PATH priority between two launches.
// Do not reuse discovery results or run the command with --version.
export async function resolveWindowsExecutableForSpawn(
  name: string,
  env: ProcessEnvRecord = process.env,
): Promise<string | null> {
  if (!name.trim()) {
    return null;
  }

  const rawPath = readEnvValue(env, "PATH");

  // An explicit Windows executable filename (e.g. tool.exe or tool.cmd) must match
  // that exact file even when PATHEXT omits that extension; letting `which` expand
  // PATHEXT here can reject `tool.exe` and select `tool.exe.cmd` instead.
  if (!hasPathSeparator(name) && /\.(?:exe|cmd|bat|com)$/i.test(name)) {
    for (const dir of uniqueAbsolutePathDirs(rawPath)) {
      const candidate = join(dir, name);
      if (await isLocalExecutable(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  const rawPathExt = readEnvValue(env, "PATHEXT");
  const rawLocalAppData = readEnvValue(env, "LOCALAPPDATA");
  const resolvedEnv: ProcessEnvRecord = { ...env };
  if (rawPath === undefined) {
    resolvedEnv.PATH = "";
  }
  if (rawPathExt === undefined) {
    resolvedEnv.PATHEXT = DEFAULT_WINDOWS_PATHEXT;
  }
  if (rawLocalAppData === undefined) {
    resolvedEnv.LOCALAPPDATA = "";
  }

  return findExecutableUncached(name, {
    env: resolvedEnv,
    probe: false,
    probeTimeoutMs: PROBE_TIMEOUT_MS,
    fallbackDirs: [],
  });
}

export async function findExecutable(
  name: string,
  options: number | ExecutableResolutionOptions = PROBE_TIMEOUT_MS,
): Promise<string | null> {
  const {
    probeTimeoutMs = PROBE_TIMEOUT_MS,
    env,
    fallbackDirs: rawFallbackDirs,
    probe = true,
  } = typeof options === "number" ? { probeTimeoutMs: options } : options;
  const trimmed = name.trim();
  if (!trimmed) {
    return null;
  }

  const fallbackDirs = normalizeFallbackDirs(rawFallbackDirs);
  const cacheKey = buildExecutableCacheKey(trimmed, env, probe, fallbackDirs);
  return getCachedOrInFlightExecutable(
    cacheKey,
    trimmed,
    () => findExecutableUncached(trimmed, { probeTimeoutMs, env, fallbackDirs, probe }),
    isLocalExecutable,
  );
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
