import { useCallback } from "react";
import { useActionHandler } from "@/actions";
import { useSidebarWorkspacePinController } from "@/hooks/use-sidebar-workspace-pin";
import { useGetCurrentRouteLocation } from "@/navigation/route-location";
import { selectHostFeature } from "@/runtime/host-features";
import { useSessionStore } from "@/stores/session-store";
import { resolveWorkspaceMapKeyByIdentity } from "@/utils/workspace-identity";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";

function resolvePinTarget(selection: { serverId: string; workspaceId: string } | null) {
  if (!selection) return null;
  const sessionState = useSessionStore.getState();
  if (!selectHostFeature(sessionState, selection.serverId, "workspacePinning")) {
    return null;
  }
  const workspaces = sessionState.sessions[selection.serverId]?.workspaces;
  const key = resolveWorkspaceMapKeyByIdentity({
    workspaces,
    workspaceId: selection.workspaceId,
  });
  const workspace = key ? workspaces?.get(key) : undefined;
  if (!workspace) return null;
  return {
    serverId: selection.serverId,
    workspaceId: workspace.id,
    pinnedAt: workspace.pinnedAt ?? null,
  };
}

// The pin shortcut used to live on the sidebar row, so it disappeared whenever the row was not
// rendered — a collapsed project or status group, a collapsed Pinned section, or focus mode.
// It belongs here instead: one registration keyed on the active route selection.
//
// Reads the live route and session store imperatively on shortcut evaluation/dispatch so switching
// workspaces does not re-render this headless shortcut host during the route commit.
export function useGlobalWorkspacePinAction() {
  const getRouteLocation = useGetCurrentRouteLocation();
  const togglePin = useSidebarWorkspacePinController();

  const handle = useCallback(() => {
    const target = resolvePinTarget(getRouteLocation().activeWorkspace);
    if (!target) {
      return { handled: false } as const;
    }
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: target.serverId,
      workspaceId: target.workspaceId,
    });
    if (!workspaceKey) {
      return { handled: false } as const;
    }
    togglePin({
      serverId: target.serverId,
      workspaceId: target.workspaceId,
      workspaceKey,
      pinnedAt: target.pinnedAt,
    });
  }, [getRouteLocation, togglePin]);

  const isEnabled = useCallback(
    () => resolvePinTarget(getRouteLocation().activeWorkspace) !== null,
    [getRouteLocation],
  );

  useActionHandler("paseo/workspace.pin", handle, {
    enabled: isEnabled,
  });
}
