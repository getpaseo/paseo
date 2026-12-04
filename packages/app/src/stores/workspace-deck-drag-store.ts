import { create } from "zustand";
import type { ActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import type { WorkspaceSplitDropTarget } from "@/screens/workspace/workspace-split-view";

/** A sidebar workspace row being dragged toward the workspace deck. */
export interface WorkspaceDeckDrag {
  target: ActiveWorkspaceSelection;
  /** Where a drop would land, or null while the pointer is outside the deck. */
  drop: WorkspaceSplitDropTarget | null;
  /** Widths of the sides the deck shows, for drawing the drop target. */
  sizes: number[];
}

interface WorkspaceDeckDragState {
  drag: WorkspaceDeckDrag | null;
  setDrag: (drag: WorkspaceDeckDrag | null) => void;
}

function isSameDrag(left: WorkspaceDeckDrag | null, right: WorkspaceDeckDrag | null): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.target.serverId === right.target.serverId &&
    left.target.workspaceId === right.target.workspaceId &&
    left.drop?.index === right.drop?.index &&
    left.drop?.position === right.drop?.position &&
    left.sizes.length === right.sizes.length &&
    left.sizes.every((size, index) => size === right.sizes[index])
  );
}

export const useWorkspaceDeckDragStore = create<WorkspaceDeckDragState>()((set) => ({
  drag: null,
  setDrag: (drag) => set((state) => (isSameDrag(state.drag, drag) ? state : { drag })),
}));
