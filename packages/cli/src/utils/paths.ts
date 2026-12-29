import { isAbsolute as isPosixAbsolute } from "node:path/posix";
import { isAbsolute as isWindowsAbsolute } from "node:path/win32";
import { resolve } from "node:path";
import type { DaemonTarget } from "./daemon-target.js";

// Explicit endpoints interpret paths on their host. The daemon also expands ~.
export function resolveCallerPath(input: string, daemonTarget: DaemonTarget): string {
  const isHomeRelative = input === "~" || input.startsWith("~/");
  if (isHomeRelative || isPosixAbsolute(input) || isWindowsAbsolute(input)) return input;
  return daemonTarget.kind === "instance" ? resolve(input) : input;
}

/**
 * Check if `candidatePath` is the same directory as `basePath` or a descendant of it.
 *
 * Handles both Unix (/) and Windows (\) path separators, including mixed separators.
 * This is important because agent cwd paths come from the agent's OS (could be Windows)
 * while the CLI filter path comes from the user (could also be Windows or Unix).
 */
export function isSameOrDescendantPath(basePath: string, candidatePath: string): boolean {
  function normalize(path: string): string {
    // Backslashes are filename characters on POSIX. UNC paths can start with //.
    const posix = path.startsWith("/") && !path.startsWith("//");
    return (posix ? path : path.replace(/\\/g, "/")).replace(/\/$/, "");
  }

  let normalizedBase = normalize(basePath);
  let normalizedCandidate = normalize(candidatePath);

  // Windows paths are case-insensitive — detect by drive letter prefix (e.g. "C:/")
  if (/^[a-zA-Z]:\//.test(normalizedBase) || /^[a-zA-Z]:\//.test(normalizedCandidate)) {
    normalizedBase = normalizedBase.toLowerCase();
    normalizedCandidate = normalizedCandidate.toLowerCase();
  }

  return (
    normalizedCandidate === normalizedBase || normalizedCandidate.startsWith(normalizedBase + "/")
  );
}

/** Shorten home directory in path */
export function shortenHomePath(path: string, home = process.env.HOME): string {
  if (!home) return path;
  const windows = process.platform === "win32";
  const base = home.replace(windows ? /[\\/]+$/ : /\/+$/, "");
  if (path === home || path === base) return "~";
  if (path.startsWith(base + "/") || (windows && path.startsWith(base + "\\"))) {
    return "~" + path.slice(base.length);
  }
  return path;
}
