import { useActiveWorkspaceArchive } from "@/hooks/use-active-workspace-archive";
import { useActionHandler } from "@/actions";

// The archive shortcut used to live on the sidebar row, so it did nothing whenever the row was not
// rendered — a collapsed project or status group, a collapsed Pinned section, or focus mode. Like
// the pin shortcut (see use-global-workspace-pin-action.ts), it is one registration keyed on the
// active route selection.
export function useGlobalWorkspaceArchiveAction() {
  const { canArchive, archive } = useActiveWorkspaceArchive();

  useActionHandler("paseo/workspace.archive", () => (archive() ? undefined : { handled: false }), {
    enabled: canArchive,
  });
}
