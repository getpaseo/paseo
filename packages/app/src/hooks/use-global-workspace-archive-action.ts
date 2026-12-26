import { useCallback } from "react";
import { useActionHandler } from "@/actions";
import { useToast } from "@/contexts/toast-context";
import { useGetCurrentRouteLocation } from "@/navigation/route-location";
import { useSessionStore } from "@/stores/session-store";
import { selectWorkspace } from "@/stores/session-store-hooks/selectors";
import { redirectIfArchivingActiveWorkspace } from "@/utils/sidebar-workspace-archive-redirect";
import { launchWorkspaceArchive } from "@/workspace/use-workspace-archive";
import { readActiveDescriptorSelection } from "@/workspace/use-workspace-archive-action";
import { isWorkspaceListed, type WorkspaceArchiveTarget } from "@/workspace/workspace-archive";

function resolveArchiveTarget(selection: { serverId: string; workspaceId: string } | null) {
  if (!selection) return null;
  const descriptor = selectWorkspace(
    useSessionStore.getState(),
    selection.serverId,
    selection.workspaceId,
  );
  if (!descriptor || descriptor.archivingAt !== null) return null;
  if (!isWorkspaceListed({ serverId: selection.serverId, workspaceId: descriptor.id })) {
    return null;
  }
  return {
    serverId: selection.serverId,
    workspaceId: descriptor.id,
    workspaceKind: descriptor.workspaceKind,
    workspaceDirectory: descriptor.workspaceDirectory,
    name: descriptor.name,
    diffStat: descriptor.diffStat,
  };
}

// The archive shortcut used to live on the sidebar row, so it did nothing whenever the row was not
// rendered — a collapsed project or status group, a collapsed Pinned section, or focus mode. Like
// the pin shortcut (see use-global-workspace-pin-action.ts), it is one registration that resolves
// the live route and session store imperatively at evaluation/dispatch so it always targets the
// currently selected workspace without re-rendering during workspace switches.
export function useGlobalWorkspaceArchiveAction() {
  const getRouteLocation = useGetCurrentRouteLocation();
  const toast = useToast();

  const redirectAfterArchive = useCallback((archived: WorkspaceArchiveTarget) => {
    redirectIfArchivingActiveWorkspace({
      ...archived,
      activeWorkspaceSelection: readActiveDescriptorSelection(),
    });
  }, []);

  const handle = useCallback(() => {
    const target = resolveArchiveTarget(getRouteLocation().activeWorkspace);
    if (!target) {
      return { handled: false } as const;
    }
    launchWorkspaceArchive({
      ...target,
      toast,
      onArchiveStarted: redirectAfterArchive,
    });
  }, [getRouteLocation, redirectAfterArchive, toast]);

  const isEnabled = useCallback(
    () => resolveArchiveTarget(getRouteLocation().activeWorkspace) !== null,
    [getRouteLocation],
  );

  useActionHandler("paseo/workspace.archive", handle, {
    enabled: isEnabled,
  });
}
