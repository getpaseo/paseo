import { useCallback } from "react";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { getFocusedWorkspaceSelection } from "@/navigation/workspace-route-navigation";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceFields } from "@/stores/session-store-hooks";
import { resolveWorkspaceMapKeyByIdentity } from "@/utils/workspace-identity";
import { redirectIfArchivingActiveWorkspace } from "@/utils/sidebar-workspace-archive-redirect";
import { useWorkspaceArchive } from "@/workspace/use-workspace-archive";
import { isWorkspaceListed, type WorkspaceArchiveTarget } from "@/workspace/workspace-archive";

// The redirect compares descriptor ids; the route's id is not guaranteed to equal one (see
// use-global-workspace-pin-action.ts), so resolve it through the session store.
function readActiveDescriptorSelection(): ActiveWorkspaceSelection | null {
  const selection = getFocusedWorkspaceSelection();
  if (!selection) {
    return null;
  }
  const workspaces = useSessionStore.getState().sessions[selection.serverId]?.workspaces;
  const key = resolveWorkspaceMapKeyByIdentity({
    workspaces,
    workspaceId: selection.workspaceId,
  });
  const descriptor = key ? workspaces?.get(key) : undefined;
  return descriptor ? { serverId: selection.serverId, workspaceId: descriptor.id } : null;
}

export interface WorkspaceArchiveAction {
  /** False when no workspace is targeted, or the targeted one is already archiving. */
  canArchive: boolean;
  /** Starts the archive for the targeted workspace. Returns false when nothing was started. */
  archive: () => boolean;
}

/**
 * Archives a specific workspace and redirects if that workspace is currently focused on screen.
 */
export function useWorkspaceArchiveAction(
  workspace: WorkspaceArchiveTarget | null,
): WorkspaceArchiveAction {
  const serverId = workspace?.serverId ?? null;
  const routeWorkspaceId = workspace?.workspaceId ?? null;
  // `id` is the descriptor id, not the route id; see use-global-workspace-pin-action.ts.
  const fields = useWorkspaceFields(serverId, routeWorkspaceId, (descriptor) => ({
    id: descriptor.id,
    workspaceKind: descriptor.workspaceKind,
    workspaceDirectory: descriptor.workspaceDirectory,
    name: descriptor.name,
    archivingAt: descriptor.archivingAt,
    diffStat: descriptor.diffStat,
  }));

  // The archive starts after the host answers and you confirm, by which time the caller that began
  // it may be gone or moved on (a resize swaps it, and switching workspaces can rebind it), and you may
  // have left workspace routes. So the redirect reads the focused route now, not this render's.
  const redirectAfterArchive = useCallback((archived: WorkspaceArchiveTarget) => {
    redirectIfArchivingActiveWorkspace({
      ...archived,
      activeWorkspaceSelection: readActiveDescriptorSelection(),
    });
  }, []);

  const archiveController = useWorkspaceArchive(
    serverId && fields
      ? {
          serverId,
          workspaceId: fields.id,
          workspaceKind: fields.workspaceKind,
          workspaceDirectory: fields.workspaceDirectory,
          name: fields.name,
          diffStat: fields.diffStat,
          onArchiveStarted: redirectAfterArchive,
        }
      : null,
  );

  const canArchive = fields !== null && fields.archivingAt === null;

  const archive = useCallback(() => {
    if (!canArchive || !serverId) {
      return false;
    }
    // Archiving hides its target immediately. Read the store in case this runs again before
    // React renders that update.
    if (!isWorkspaceListed({ serverId, workspaceId: fields.id })) {
      return false;
    }
    archiveController.archive();
    return true;
  }, [archiveController, canArchive, fields, serverId]);

  return { canArchive, archive };
}
