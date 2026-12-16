import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import {
  useWorkspaceArchiveAction,
  type WorkspaceArchiveAction,
} from "@/workspace/use-workspace-archive-action";

export type ActiveWorkspaceArchive = WorkspaceArchiveAction;

/**
 * Archives the workspace the route points at. Used above the deck (for example, by the global
 * keyboard shortcut) where there is no enclosing workspace ref.
 */
export function useActiveWorkspaceArchive(): ActiveWorkspaceArchive {
  return useWorkspaceArchiveAction(useActiveWorkspaceSelection());
}
