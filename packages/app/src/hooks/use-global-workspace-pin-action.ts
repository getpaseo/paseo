import { useCallback } from "react";
import { useActionHandler } from "@/actions";
import { useWorkspacePinToggle } from "@/hooks/use-workspace-pin-toggle";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";

// The pin shortcut used to live on the sidebar row, so it disappeared whenever the row was not
// rendered — a collapsed project or status group, a collapsed Pinned section, or focus mode.
// It belongs here instead: one registration keyed on the active route selection.
//
// "Active workspace" means the route selection, not a focused pane. Those are equivalent today
// (panes belong to the routed workspace, and /settings parses to no selection, which correctly
// disables the handler). Revisit this if panes ever span workspaces.
export function useGlobalWorkspacePinAction() {
  const selection = useActiveWorkspaceSelection();
  const pin = useWorkspacePinToggle(selection?.serverId ?? null, selection?.workspaceId ?? null);

  const handle = useCallback(() => {
    if (!pin) {
      return { handled: false } as const;
    }
    pin.toggle();
  }, [pin]);

  useActionHandler("paseo/workspace.pin", handle, {
    enabled: pin !== null,
  });
}
