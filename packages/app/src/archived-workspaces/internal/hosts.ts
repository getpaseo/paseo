import type { ArchivedWorkspacePayload } from "@getpaseo/protocol/messages";

export interface ArchivedWorkspaceAgent {
  id: string;
  title: string | null;
  provider: string;
}

export interface ArchivedWorkspace {
  /** `serverId:workspaceId` */
  key: string;
  serverId: string;
  workspaceId: string;
  name: string;
  projectName: string | null;
  /** The host's project ID. */
  projectKey: string | null;
  branch: string | null;
  archivedAt: Date;
  /** The chat used last comes first. Empty for a workspace that never had an agent. */
  agents: ArchivedWorkspaceAgent[];
}

export function latestArchiveFirst(left: ArchivedWorkspace, right: ArchivedWorkspace): number {
  return (
    right.archivedAt.getTime() - left.archivedAt.getTime() || left.key.localeCompare(right.key)
  );
}

export function fromPayload(
  serverId: string,
  payload: ArchivedWorkspacePayload,
): ArchivedWorkspace {
  return {
    key: `${serverId}:${payload.workspaceId}`,
    serverId,
    workspaceId: payload.workspaceId,
    name: payload.name,
    projectName: payload.projectName,
    projectKey: payload.projectId,
    branch: payload.branch,
    archivedAt: new Date(payload.archivedAt),
    agents: payload.agents,
  };
}
