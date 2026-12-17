import type { WorkspaceDescriptor } from "@/stores/session-store";

function trimNonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function normalizeWorkspaceOpaqueId(value: string | null | undefined): string | null {
  return trimNonEmpty(value);
}

function isWindowsPath(value: string): boolean {
  return (
    /^[A-Za-z]:[\\/]/.test(value) ||
    /^[\\/]{2}\?[\\/]/.test(value) ||
    /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(value)
  );
}

function unwrapWindowsExtendedPath(value: string): string {
  const extendedUncMatch = /^\/\/\?\/UNC\/([^/]+)\/([^/]+)(?:\/(.*))?$/i.exec(value);
  if (extendedUncMatch) {
    const [, host, share, rest] = extendedUncMatch;
    return rest !== undefined ? `//${host}/${share}/${rest}` : `//${host}/${share}`;
  }
  if (/^\/\/\?\/([A-Za-z]:\/.*)$/.test(value)) {
    return value.slice(4);
  }
  return value;
}

export function normalizeWorkspacePath(value: string | null | undefined): string | null {
  if (typeof value !== "string" || value.trim().length === 0) {
    return null;
  }

  if (isWindowsPath(value)) {
    const unwrapped = unwrapWindowsExtendedPath(value.replace(/\\/g, "/"));

    const driveMatch = /^([A-Za-z]):\/(.*)$/.exec(unwrapped);
    if (driveMatch) {
      const drive = driveMatch[1].toUpperCase();
      const rest = driveMatch[2].replace(/\/+$/, "");
      return rest.length > 0 ? `${drive}:/${rest}` : `${drive}:/`;
    }

    const uncMatch = /^\/\/([^/]+)\/([^/]+)(?:\/(.*))?$/.exec(unwrapped);
    if (uncMatch) {
      const [, host, share, rawRest = ""] = uncMatch;
      const rest = rawRest.replace(/\/+$/, "");
      return rest.length > 0 ? `//${host}/${share}/${rest}` : `//${host}/${share}`;
    }
  }

  if (value === "/") {
    return value;
  }
  const withoutTrailingSlash = value.replace(/\/+$/, "");
  return withoutTrailingSlash.length > 0 ? withoutTrailingSlash : "/";
}

// The daemon can run on a different OS. Only a drive, device prefix or UNC
// backslashes establish Windows semantics. A leading // alone can be POSIX.
// This is the daemon's looksLikeDefiniteWindowsPath rule.
function isDefiniteWindowsPath(path: string): boolean {
  return /^(?:[a-z]:[\\/]|[\\/]{2}\?[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/i.test(path);
}

function directoryParts(path: string, windows: boolean): string[] | null {
  const normalized = windows ? normalizeWorkspacePath(path) : path;
  if (!normalized) return null;

  // Keep the drive or UNC share outside the stack so ".." cannot escape it.
  const root = windows
    ? normalized.match(/^(?:[A-Z]:\/|\/\/[^/]+\/[^/]+)/)?.[0]
    : normalized.match(/^\//)?.[0];
  if (!root) return null;
  const parts: string[] = [root];
  for (const part of normalized.slice(root.length).split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length > 1) parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts;
}

/**
 * The path segments of `directory` below `root`, or null when it is outside.
 * An empty list means the same directory. Windows paths compare ignoring case,
 * separators, trailing slashes and dot segments.
 */
export function relativeDirectoryWithin(directory: string, root: string): string[] | null {
  const windows = isDefiniteWindowsPath(directory) || isDefiniteWindowsPath(root);
  const rootParts = directoryParts(root, windows);
  const entryParts = directoryParts(directory, windows);
  if (!rootParts || !entryParts || rootParts.length > entryParts.length) return null;
  for (const [index, part] of rootParts.entries()) {
    const other = entryParts[index]!;
    if (part !== other && !(windows && part.toLowerCase() === other.toLowerCase())) return null;
  }
  return entryParts.slice(rootParts.length);
}

export function resolveWorkspaceRouteId(input: {
  routeWorkspaceId: string | null | undefined;
}): string | null {
  return normalizeWorkspaceOpaqueId(input.routeWorkspaceId);
}

export function resolveWorkspaceMapKeyByIdentity(input: {
  workspaces: Map<string, WorkspaceDescriptor> | null | undefined;
  workspaceId: string | null | undefined;
}): string | null {
  const normalizedWorkspaceId = normalizeWorkspaceOpaqueId(input.workspaceId);
  if (!normalizedWorkspaceId) {
    return null;
  }

  const workspaces = input.workspaces;
  if (!workspaces) {
    return null;
  }

  if (workspaces.has(normalizedWorkspaceId)) {
    return normalizedWorkspaceId;
  }

  for (const [workspaceKey, workspace] of workspaces) {
    if (normalizeWorkspaceOpaqueId(workspace.id) === normalizedWorkspaceId) {
      return workspaceKey;
    }
  }

  return null;
}
