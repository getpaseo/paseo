import { useActionHandler, useActionScope } from "@/actions";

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
