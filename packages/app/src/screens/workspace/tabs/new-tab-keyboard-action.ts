import { useCallback } from "react";
import { useActionHandler, useActionScope } from "@/actions";
import { useIsCompactFormFactor } from "@/constants/layout";
import { resolveWorkspaceLayoutMode } from "@/shell-layout/layout-mode";
import { useWorkspaceScreenModel } from "@/workspace/context";

/**
 * Opens the new-tab menu in the pane that owns the keys. The pane is a scope,
 * so it goes ahead of the workspace's own handler, which opens it in whichever
 * pane has focus.
 */
export function useWorkspaceNewTabKeyboardAction({
  ownsKeyboardShortcuts,
  createNewTab,
}: {
  ownsKeyboardShortcuts: boolean;
  createNewTab: () => void;
}) {
  const actionScope = useActionScope("paseo/workspace-pane", { active: ownsKeyboardShortcuts });
  useActionHandler("paseo/workspace.tab.menu.open", createNewTab, { scope: actionScope });
}

/**
 * A single pane has no pane component to own the new-tab keys, so the focused screen owns them for
 * the focused pane.
 */
export function useSinglePaneNewTabAction({
  isFocused,
  focusedPaneId,
}: {
  isFocused: boolean;
  focusedPaneId: string | undefined;
}) {
  const { commands } = useWorkspaceScreenModel();
  const isCompact = useIsCompactFormFactor();
  const createNewTab = useCallback(() => {
    commands.tabs.openNewTab({ paneId: focusedPaneId });
  }, [commands, focusedPaneId]);
  useWorkspaceNewTabKeyboardAction({
    ownsKeyboardShortcuts:
      isFocused && resolveWorkspaceLayoutMode({ canDockSidebars: !isCompact }) === "single-pane",
    createNewTab,
  });
}
