import { constants as fsConstants, existsSync } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, resolve } from "node:path";
import { RUNTIME_CONTROL_ENV_KEYS, type ProcessEnvRecord } from "../server/paseo-env.js";
import { execCommand } from "../utils/spawn.js";
import which from "which";
import {
  buildExecutableCacheKey,
  getCachedOrInFlightExecutable,
  invalidateExecutableCache,
  isExecutableLaunchFailure,
} from "./cache.js";
import { windowsExecutableResolution } from "./windows.js";

export { invalidateExecutableCache, isExecutableLaunchFailure };

const PROBE_TIMEOUT_MS = 2000;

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
  const {
    probeTimeoutMs: timeoutMs = PROBE_TIMEOUT_MS,
    env,
    envMode,
  } = typeof options === "number" ? { probeTimeoutMs: options } : options;
  try {
    await execCommand(executablePath, ["--version"], {
      baseEnv: env,
      envMode,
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
  envMode?: "external" | "internal";
  env?: ProcessEnvRecord;
  /** When false, resolves using the same candidate rules (including Windows WinGet fallback) without spawning `--version`. */
  probe?: boolean;
}

async function findExecutableUncached(
  trimmed: string,
  options: {
    probeTimeoutMs: number;
    env?: ProcessEnvRecord;
    envMode?: ExecutableResolutionOptions["envMode"];
    probe: boolean;
  },
): Promise<string | null> {
  const { probeTimeoutMs, env, envMode, probe } = options;
  const checkCandidate = probe
    ? (command: string, timeout: number) =>
        probeExecutable(command, { probeTimeoutMs: timeout, env, envMode })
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

function hasConfiguredRuntimeControls(env?: ProcessEnvRecord): boolean {
  return RUNTIME_CONTROL_ENV_KEYS.some((key) => env?.[key] !== undefined);
}

export async function findExecutable(
  name: string,
  options: number | ExecutableResolutionOptions = PROBE_TIMEOUT_MS,
): Promise<string | null> {
  const {
    probeTimeoutMs = PROBE_TIMEOUT_MS,
    env,
    envMode,
    probe = true,
  } = typeof options === "number" ? { probeTimeoutMs: options } : options;
  const trimmed = name.trim();
  if (!trimmed) {
    return null;
  }

  // A configured runtime can change whether --version succeeds for the same path.
  if (probe && envMode === "internal" && hasConfiguredRuntimeControls(env)) {
    return findExecutableUncached(trimmed, { probeTimeoutMs, env, envMode, probe });
  }
  const cacheKey = buildExecutableCacheKey(trimmed, env, probe);
  return getCachedOrInFlightExecutable(
    cacheKey,
    trimmed,
    () => findExecutableUncached(trimmed, { probeTimeoutMs, env, envMode, probe }),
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
