import { useCallback } from "react";
import { useActionHandler, useActionScope } from "@/actions";
import { useWorkspaceScreenModel } from "@/workspace/context";

/**
 * Opens the new-tab menu in the pane that owns the keys. The pane is a scope,
 * so it goes ahead of the workspace's own handler, which opens it in whichever
 * pane has focus. A split pane binds this for itself; a single pane has no pane
 * component to do it, so the screen binds it for the focused pane.
 */
export function useWorkspaceNewTabKeyboardAction({
  ownsKeyboardShortcuts,
  paneId,
}: {
  ownsKeyboardShortcuts: boolean;
  paneId: string | undefined;
}) {
  const { commands } = useWorkspaceScreenModel();
  const createNewTab = useCallback(() => {
    commands.tabs.openNewTab({ paneId });
  }, [commands, paneId]);
  const actionScope = useActionScope("paseo/workspace-pane", { active: ownsKeyboardShortcuts });
  useActionHandler("paseo/workspace.tab.menu.open", createNewTab, { scope: actionScope });
}
