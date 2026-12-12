import type { Href } from "expo-router";
import type { ActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import { buildWorkspaceArchiveRedirectRoute } from "@/utils/workspace-archive-navigation";

export interface RedirectIfArchivingActiveWorkspaceInput {
  serverId: string;
  workspaceId: string;
  activeWorkspaceSelection: ActiveWorkspaceSelection | null;
  archivingWorkspaces?: readonly ActiveWorkspaceSelection[];
}

export interface RedirectIfArchivingActiveWorkspaceDeps {
  readSidebarTargets: () => readonly ActiveWorkspaceSelection[];
  navigateToWorkspace: (target: ActiveWorkspaceSelection) => void;
  navigateToRoute: (route: Href) => void;
  readWorkspaces: (serverId: string) => Iterable<WorkspaceDescriptor>;
}

export function redirectIfArchivingActiveWorkspace(
  input: RedirectIfArchivingActiveWorkspaceInput,
  deps: RedirectIfArchivingActiveWorkspaceDeps,
): boolean {
  if (
    input.activeWorkspaceSelection?.serverId !== input.serverId ||
    input.activeWorkspaceSelection.workspaceId !== input.workspaceId
  ) {
    return false;
  }

  const targets = deps.readSidebarTargets();
  const index = targets.findIndex(
    (target) => target.serverId === input.serverId && target.workspaceId === input.workspaceId,
  );
  if (index >= 0) {
    const archiving = input.archivingWorkspaces ?? [input];
    const available = (target: ActiveWorkspaceSelection) =>
      !archiving.some(
        (item) => item.serverId === target.serverId && item.workspaceId === target.workspaceId,
      );
    const neighbor =
      targets.slice(0, index).findLast(available) ?? targets.slice(index + 1).find(available);
    if (neighbor) {
      deps.navigateToWorkspace(neighbor);
      return true;
    }
  }

  deps.navigateToRoute(
    buildWorkspaceArchiveRedirectRoute({
      serverId: input.serverId,
      archivedWorkspaceId: input.workspaceId,
      workspaces: deps.readWorkspaces(input.serverId),
    }),
  );
  return true;
}
