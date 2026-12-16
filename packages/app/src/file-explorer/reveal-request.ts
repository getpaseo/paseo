import { create } from "zustand";
import type { WorkspaceRef } from "@/workspace/ref";

/**
 * "Scroll the tree to this entry", asked for from outside the tree. The tree may not be mounted
 * yet, so the request waits here until a tree shows the row and consumes it. Not persisted.
 */
interface ExplorerRevealState {
  pathByWorkspaceKey: Record<string, string>;
  request: (workspace: WorkspaceRef, path: string) => void;
  consume: (workspace: WorkspaceRef) => void;
}

export function selectRevealedExplorerPath(
  state: Pick<ExplorerRevealState, "pathByWorkspaceKey">,
  workspace: WorkspaceRef,
): string | null {
  return state.pathByWorkspaceKey[workspace.key] ?? null;
}

export const useExplorerRevealStore = create<ExplorerRevealState>()((set) => ({
  pathByWorkspaceKey: {},
  request: (workspace, path) =>
    set((state) => ({
      pathByWorkspaceKey: { ...state.pathByWorkspaceKey, [workspace.key]: path },
    })),
  consume: (workspace) =>
    set((state) => {
      if (!(workspace.key in state.pathByWorkspaceKey)) {
        return state;
      }
      const pathByWorkspaceKey = { ...state.pathByWorkspaceKey };
      delete pathByWorkspaceKey[workspace.key];
      return { pathByWorkspaceKey };
    }),
}));
