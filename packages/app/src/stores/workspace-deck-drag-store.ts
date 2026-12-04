import { create } from "zustand";
import type { ActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import type { WorkspaceSplitSide } from "@/screens/workspace/workspace-split-view";

/** A sidebar workspace row being dragged over the workspace deck. */
export interface WorkspaceDeckDrag {
  target: ActiveWorkspaceSelection;
  /** The deck side under the pointer, or null while the pointer is outside the deck. */
  side: WorkspaceSplitSide | null;
}

interface WorkspaceDeckDragState {
  drag: WorkspaceDeckDrag | null;
  setDrag: (drag: WorkspaceDeckDrag | null) => void;
}

export const useWorkspaceDeckDragStore = create<WorkspaceDeckDragState>()((set) => ({
  drag: null,
  setDrag: (drag) =>
    set((state) =>
      state.drag?.side === drag?.side &&
      state.drag?.target.serverId === drag?.target.serverId &&
      state.drag?.target.workspaceId === drag?.target.workspaceId
        ? state
        : { drag },
    ),
}));
