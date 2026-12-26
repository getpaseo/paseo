import { useCallback, useEffect, useRef, useState } from "react";
import { WorkspaceRenameModal } from "@/workspace-rename";
import { useActionHandler } from "@/actions";
import { useGetCurrentRouteLocation, useSubscribeRouteLocation } from "@/navigation/route-location";
import { useSessionStore } from "@/stores/session-store";
import { resolveWorkspaceMapKeyByIdentity } from "@/utils/workspace-identity";

interface RenameTarget {
  serverId: string;
  workspaceId: string;
  name: string;
  title: string | null;
}

function resolveRenameTarget(
  selection: { serverId: string; workspaceId: string } | null,
): RenameTarget | null {
  if (!selection) return null;
  const workspaces = useSessionStore.getState().sessions[selection.serverId]?.workspaces;
  const key = resolveWorkspaceMapKeyByIdentity({
    workspaces,
    workspaceId: selection.workspaceId,
  });
  const workspace = key ? workspaces?.get(key) : undefined;
  if (!workspace) return null;
  return {
    serverId: selection.serverId,
    workspaceId: workspace.id,
    name: workspace.name,
    title: workspace.title ?? null,
  };
}

/**
 * The rename dialog used to live only on the sidebar row, so it was unreachable whenever that row
 * was not rendered — a collapsed project or status group, a collapsed Pinned section, or focus
 * mode. This is the same fix `use-global-workspace-pin-action.ts` applies to pin: one registration
 * keyed on the active route selection.
 *
 * Reads the live route and session store imperatively on shortcut evaluation/dispatch so switching
 * workspaces does not re-render a closed modal host during the route commit.
 *
 * Sidebar rows keep their own modal instances. They rename *their* workspace, not the active one.
 */
export function WorkspaceRenameHost() {
  const getRouteLocation = useGetCurrentRouteLocation();
  const [openTarget, setOpenTarget] = useState<RenameTarget | null>(null);
  const openTargetRef = useRef<RenameTarget | null>(null);
  openTargetRef.current = openTarget;
  const openFrameRef = useRef<number | null>(null);

  const cancelPendingOpen = useCallback(() => {
    if (openFrameRef.current !== null) {
      cancelAnimationFrame(openFrameRef.current);
      openFrameRef.current = null;
    }
  }, []);

  useEffect(() => cancelPendingOpen, [cancelPendingOpen]);

  // The command center closes and dispatches in the same React batch, so opening synchronously
  // would mount this modal while the palette is still unmounting — on Android the portal stacking
  // lands the dialog behind it, and on web the palette's teardown steals focus back from the
  // input. Wait a frame. (The caller has already cleared the focus-restore element.)
  const handle = useCallback(() => {
    const target = resolveRenameTarget(getRouteLocation().activeWorkspace);
    if (!target) return { handled: false } as const;
    cancelPendingOpen();
    openFrameRef.current = requestAnimationFrame(() => {
      openFrameRef.current = null;
      setOpenTarget(target);
    });
  }, [cancelPendingOpen, getRouteLocation]);

  const handleClose = useCallback(() => {
    cancelPendingOpen();
    setOpenTarget(null);
  }, [cancelPendingOpen]);

  // Closing on workspace change avoids renaming whatever the user navigated to instead.
  useSubscribeRouteLocation(
    useCallback(() => {
      cancelPendingOpen();
      if (openTargetRef.current !== null) {
        setOpenTarget(null);
      }
    }, [cancelPendingOpen]),
  );

  const isEnabled = useCallback(
    () => resolveRenameTarget(getRouteLocation().activeWorkspace) !== null,
    [getRouteLocation],
  );

  useActionHandler("paseo/workspace.rename", handle, {
    enabled: isEnabled,
  });

  if (!openTarget) return null;

  return (
    <WorkspaceRenameModal
      visible
      workspace={openTarget}
      onClose={handleClose}
      testID="workspace-rename-modal-global"
    />
  );
}
