import { homedir } from "node:os";
import { isAbsolute, posix, resolve, win32 } from "node:path";

export function assertAbsolutePath(cwd: string): void {
  if (!posix.isAbsolute(cwd) && !win32.isAbsolute(cwd)) {
    throw new Error("cwd must be absolute path");
  }
}

function hasHomePrefix(value: string, platform: NodeJS.Platform = process.platform): boolean {
  return (
    value === "~" || value.startsWith("~/") || (platform === "win32" && value.startsWith("~\\"))
  );
}

export function expandUserPath(value: string, options?: { platform?: NodeJS.Platform }): string {
  const platform = options?.platform ?? process.platform;
  const trimmed = value.trim();
  if (hasHomePrefix(trimmed, platform)) {
    const relative =
      platform === "win32" && trimmed.startsWith("~\\")
        ? trimmed.slice(2).replace(/\\/g, "/")
        : trimmed.slice(2);
    return resolve(homedir(), relative);
  }
  return resolve(trimmed);
}

export function resolvePathFromBase(
  baseCwd: string,
  requestedPath: string,
  options?: { platform?: NodeJS.Platform },
): string {
  const platform = options?.platform ?? process.platform;
  const trimmed = requestedPath.trim();
  if (hasHomePrefix(trimmed, platform) || isAbsolute(trimmed)) {
    return expandUserPath(trimmed, { platform });
  }
  return resolve(baseCwd, trimmed);
}

export function isSameOrDescendantPath(
  basePath: string,
  candidatePath: string,
  options?: { platform?: NodeJS.Platform },
): boolean {
  const isWindowsPath = (options?.platform ?? process.platform) === "win32";
  const normalize = (value: string): string => {
    if (isWindowsPath) {
      return value.replace(/\\/g, "/").replace(/\/$/, "").toLowerCase();
    }
    return value.replace(/\/$/, "");
  };
  const normalizedBase = normalize(basePath);
  const normalizedCandidate = normalize(candidatePath);

  return (
    normalizedCandidate === normalizedBase || normalizedCandidate.startsWith(normalizedBase + "/")
  );
}
