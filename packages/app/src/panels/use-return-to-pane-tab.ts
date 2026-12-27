import { useMemo } from "react";
import { useEnclosingPaneTab } from "@/panels/pane-context";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";

/**
 * Brings the user back to the pane tab around this component from anywhere in the app, or null
 * on a screen with no panes.
 */
export function useReturnToPaneTab(): (() => void) | null {
  const tab = useEnclosingPaneTab();
  const serverId = tab?.workspace.serverId;
  const workspaceId = tab?.workspace.workspaceId;
  const target = tab?.target;
  return useMemo(() => {
    if (!serverId || !workspaceId || !target) {
      return null;
    }
    return () => {
      navigateToWorkspace({ serverId, workspaceId, target });
    };
  }, [serverId, target, workspaceId]);
}
