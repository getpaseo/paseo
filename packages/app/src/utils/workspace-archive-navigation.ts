import type { Href } from "expo-router";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import { buildHostRootRoute, buildNewWorkspaceRoute } from "@/utils/host-routes";
import { resolveWorkspaceRouteId } from "@/utils/workspace-identity";

export function buildWorkspaceArchiveRedirectRoute(input: {
  serverId: string;
  archivedWorkspaceId: string;
  workspaces: Iterable<WorkspaceDescriptor>;
}): Href {
  const archivedWorkspaceId = resolveWorkspaceRouteId({
    routeWorkspaceId: input.archivedWorkspaceId,
  });
  if (!archivedWorkspaceId) {
    return buildHostRootRoute(input.serverId);
  }

  const archivedWorkspace =
    Array.from(input.workspaces).find((workspace) => workspace.id === archivedWorkspaceId) ?? null;
  if (!archivedWorkspace) {
    return buildHostRootRoute(input.serverId);
  }
  // A workspace with no project has no project to start the next one in.
  if (archivedWorkspace.projectId === null) {
    return buildNewWorkspaceRoute({ serverId: input.serverId });
  }
  const sourceDirectory = archivedWorkspace.projectRootPath || archivedWorkspace.workspaceDirectory;
  if (!sourceDirectory) {
    return buildHostRootRoute(input.serverId);
  }

  return buildNewWorkspaceRoute({
    serverId: input.serverId,
    sourceDirectory,
    displayName: archivedWorkspace.projectDisplayName ?? undefined,
    projectId: archivedWorkspace.projectId,
    projectAsDefault: true,
  });
}
