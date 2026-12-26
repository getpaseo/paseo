import { useDeferredActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { useActionHandler } from "@/actions";
import { useWorkspaceArchiveAction } from "@/workspace/use-workspace-archive-action";

// The archive shortcut used to live on the sidebar row, so it did nothing whenever the row was not
// rendered — a collapsed project or status group, a collapsed Pinned section, or focus mode. Like
// the pin shortcut (see use-global-workspace-pin-action.ts), it is one registration keyed on the
// active route selection. Follows the route in a NormalPriority task so switching workspaces does
// not force a second synchronous commit ahead of the destination render.
export function useGlobalWorkspaceArchiveAction() {
  const { canArchive, archive } = useWorkspaceArchiveAction(useDeferredActiveWorkspaceSelection());

  useActionHandler("paseo/workspace.archive", () => (archive() ? undefined : { handled: false }), {
    enabled: canArchive,
  });
}
