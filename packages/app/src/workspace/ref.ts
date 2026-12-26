export interface WorkspaceRef {
  readonly serverId: string;
  readonly workspaceId: string;
  /** `${serverId}:${workspaceId}`. The only string that keys workspace state. */
  readonly key: string;
}

export interface WorkspaceRefInput {
  serverId: string | null | undefined;
  workspaceId: string | null | undefined;
}

const workspaceRefsByServer = new Map<string, Map<string, WorkspaceRef>>();

function trimNonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function internWorkspaceRef(serverId: string, workspaceId: string): WorkspaceRef {
  let byWorkspace = workspaceRefsByServer.get(serverId);
  const existing = byWorkspace?.get(workspaceId);
  if (existing) {
    return existing;
  }
  if (!byWorkspace) {
    byWorkspace = new Map<string, WorkspaceRef>();
    workspaceRefsByServer.set(serverId, byWorkspace);
  }
  const ref: WorkspaceRef = Object.freeze({
    serverId,
    workspaceId,
    key: `${serverId}:${workspaceId}`,
  });
  byWorkspace.set(workspaceId, ref);
  return ref;
}

/** The one parse. Route params and untrusted inputs become an interned ref here or are rejected. */
export function parseWorkspaceRef(input: WorkspaceRefInput): WorkspaceRef | null {
  const serverId = trimNonEmpty(input.serverId);
  const workspaceId = trimNonEmpty(input.workspaceId);
  if (!serverId || !workspaceId) {
    return null;
  }
  return internWorkspaceRef(serverId, workspaceId);
}

/** Interned: two refs to one workspace are the same frozen object, so `===` compares identity. */
export function workspaceRef(serverId: string, workspaceId: string): WorkspaceRef {
  const ref = parseWorkspaceRef({ serverId, workspaceId });
  if (!ref) {
    throw new Error("workspaceRef requires non-empty serverId and workspaceId");
  }
  return ref;
}

/** Parses a `${serverId}:${workspaceId}` key into an interned ref. Server ids contain no colon. */
export function workspaceRefFromKey(workspaceKey: string): WorkspaceRef | null {
  const separator = workspaceKey.indexOf(":");
  if (separator <= 0 || separator === workspaceKey.length - 1) {
    return null;
  }
  return parseWorkspaceRef({
    serverId: workspaceKey.slice(0, separator),
    workspaceId: workspaceKey.slice(separator + 1),
  });
}
