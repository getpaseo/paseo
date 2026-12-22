import { homedir } from "node:os";
import { posix, resolve, win32 } from "node:path";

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
  return resolvePathFromBase(".", value.trim(), options);
}

// A directory listing can supply an exact filename, including leading or trailing whitespace.
export function resolvePathFromBase(
  baseCwd: string,
  requestedPath: string,
  options?: { platform?: NodeJS.Platform },
): string {
  const platform = options?.platform ?? process.platform;
  if (hasHomePrefix(requestedPath, platform)) {
    const relative =
      platform === "win32" && requestedPath.startsWith("~\\")
        ? requestedPath.slice(2).replace(/\\/g, "/")
        : requestedPath.slice(2);
    return resolve(homedir(), relative);
  }
  return resolve(baseCwd, requestedPath);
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
