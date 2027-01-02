export function stripCwdPrefix(filePath: string, cwd?: string): string {
  if (!cwd || !filePath) {
    return filePath;
  }

  const normalizedCwd = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  const normalizedPath = filePath.replace(/\\/g, "/");
  const prefix = `${normalizedCwd}/`;

  if (normalizedPath.startsWith(prefix)) {
    return normalizedPath.slice(prefix.length);
  }
  if (normalizedPath === normalizedCwd) {
    return ".";
  }
  return filePath;
}

const EXTENDED_LOCAL_DRIVE_PATH = /^[\\/]{2}\?[\\/]([A-Za-z]:[\\/].*)$/;
const EXTENDED_UNC_PATH = /^[\\/]{2}\?[\\/]UNC[\\/]([^\\/]+)[\\/]([^\\/]+)(?:[\\/](.*))?$/i;
const UNC_PATH = /^[\\/]{2}([^\\/]+)[\\/]([^\\/]+)(?:[\\/](.*))?$/;

export type ParsedLocalImagePath =
  | { kind: "drive"; path: string }
  | { kind: "posix"; path: string }
  | { kind: "relative"; path: string }
  | {
      kind: "unc";
      host: string;
      share: string;
      segments: string[];
      canonical: string;
    };

export function decodeFileUriComponentOnce(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function parseUncPath(value: string): Extract<ParsedLocalImagePath, { kind: "unc" }> | null {
  if (EXTENDED_LOCAL_DRIVE_PATH.test(value)) {
    return null;
  }

  const match = EXTENDED_UNC_PATH.exec(value) ?? UNC_PATH.exec(value);
  if (!match) {
    return null;
  }

  const [, host, share, rest = ""] = match;
  if (!host || !share || host === "." || host === "?") {
    return null;
  }

  const segments: string[] = [];
  for (const segment of rest.split(/[\\/]+/)) {
    if (!segment || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (segments.length === 0) {
        return null;
      }
      segments.pop();
      continue;
    }
    segments.push(segment);
  }

  const canonical = `\\\\${host}\\${share}${segments.length > 0 ? `\\${segments.join("\\")}` : ""}`;
  return { kind: "unc", host, share, segments, canonical };
}

export function isUncPathWithinRoot(
  candidate: Extract<ParsedLocalImagePath, { kind: "unc" }>,
  workspaceRoot?: string | null,
): boolean {
  const trimmedRoot = workspaceRoot?.trim();
  if (!trimmedRoot) {
    return false;
  }

  const root = parseUncPath(trimmedRoot);
  if (!root) {
    return false;
  }

  if (
    candidate.host.toLowerCase() !== root.host.toLowerCase() ||
    candidate.share.toLowerCase() !== root.share.toLowerCase()
  ) {
    return false;
  }

  if (candidate.segments.length < root.segments.length) {
    return false;
  }

  for (let index = 0; index < root.segments.length; index += 1) {
    if (candidate.segments[index]?.toLowerCase() !== root.segments[index]?.toLowerCase()) {
      return false;
    }
  }

  return true;
}

export function relativeUncPath(
  candidate: Extract<ParsedLocalImagePath, { kind: "unc" }>,
  workspaceRoot: string,
): string | null {
  if (!isUncPathWithinRoot(candidate, workspaceRoot)) {
    return null;
  }
  const root = parseUncPath(workspaceRoot.trim());
  if (!root) {
    return null;
  }
  const remainder = candidate.segments.slice(root.segments.length);
  return remainder.length > 0 ? remainder.join("/") : ".";
}

/**
 * Strip URL query/fragment suffixes (`?foo#bar`) from a Markdown image source
 * without truncating a leading Windows extended-length `\\?\` prefix.
 */
export function stripLocalImageQueryAndFragment(source: string): string {
  if (/^[\\/]{2}\?[\\/]/.test(source)) {
    return `${source.slice(0, 4)}${source.slice(4).replace(/[?#].*$/, "")}`;
  }
  return source.replace(/[?#].*$/, "");
}

/**
 * Parse a local filesystem image path or `file:` URI into a normalized drive,
 * POSIX, relative, or UNC path while rejecting Win32 device namespace paths
 * (`\\.\...`, `\\?\...` outside local drives and `\\?\UNC\...`) and malformed
 * `file:` URIs.
 */
export function parseLocalImagePath(source: string): ParsedLocalImagePath | null {
  const trimmed = source.trim();
  if (!trimmed) {
    return null;
  }

  if (/^file:/i.test(trimmed)) {
    const withoutQueryOrFragment = trimmed.replace(/[?#].*$/, "");
    if (/^file:\/\/\//i.test(withoutQueryOrFragment)) {
      const decoded = decodeFileUriComponentOnce(withoutQueryOrFragment.slice("file://".length));
      if (/^\/[\\/]/.test(decoded)) {
        return parseUncPath(decoded.startsWith("/\\") ? decoded.slice(1) : decoded);
      }
      const driveMatch = /^\/([A-Za-z]:[\\/].*)$/.exec(decoded);
      if (driveMatch?.[1]) {
        return { kind: "drive", path: driveMatch[1].replace(/\\/g, "/") };
      }
      return { kind: "posix", path: decoded };
    }
    if (/^file:\/\//i.test(withoutQueryOrFragment)) {
      const decoded = decodeFileUriComponentOnce(withoutQueryOrFragment.slice("file://".length));
      return parseUncPath(`//${decoded}`);
    }
    return null;
  }

  const extendedDriveMatch = EXTENDED_LOCAL_DRIVE_PATH.exec(trimmed);
  if (extendedDriveMatch?.[1]) {
    return { kind: "drive", path: extendedDriveMatch[1].replace(/\\/g, "/") };
  }

  if (/^[\\/]{2}/.test(trimmed)) {
    return parseUncPath(trimmed);
  }

  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    return { kind: "drive", path: trimmed.replace(/\\/g, "/") };
  }

  if (trimmed.startsWith("/")) {
    return { kind: "posix", path: trimmed };
  }

  return { kind: "relative", path: trimmed };
}
