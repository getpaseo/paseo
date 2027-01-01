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

export function isWindowsPath(value: string): boolean {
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

/** Windows paths differ only by case on a case-insensitive filesystem, so they fold it. */
export function isSameWorkspacePath(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  const normalizedLeft = normalizeWorkspacePath(left);
  const normalizedRight = normalizeWorkspacePath(right);
  if (normalizedLeft === null || normalizedRight === null) {
    return false;
  }
  if (isWindowsPath(left!) || isWindowsPath(right!)) {
    return normalizedLeft.toLowerCase() === normalizedRight.toLowerCase();
  }
  return normalizedLeft === normalizedRight;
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

/** Resolve many lookups against one immutable workspace map. */
export function createWorkspaceMapKeyResolver(
  workspaces: ReadonlyMap<string, Pick<WorkspaceDescriptor, "id">>,
): (workspaceId: string | null | undefined) => string | null {
  let keysById: Map<string, string> | undefined;
  return (workspaceId) => {
    const id = normalizeWorkspaceOpaqueId(workspaceId);
    if (!id) return null;
    if (workspaces.has(id)) return id;

    if (!keysById) {
      keysById = new Map();
      for (const [key, workspace] of workspaces) {
        const normalized = normalizeWorkspaceOpaqueId(workspace.id);
        if (normalized && normalized !== key && !keysById.has(normalized))
          keysById.set(normalized, key);
      }
    }
    return keysById.get(id) ?? null;
  };
}
