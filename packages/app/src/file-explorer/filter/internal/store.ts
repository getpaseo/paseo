import { create } from "zustand";
import type { WorkspaceRef } from "@/workspace/ref";

/** What is typed in each workspace's Files filter. Not persisted. */
interface FileFilterState {
  queryByWorkspaceKey: Record<string, string>;
  setQuery: (workspace: WorkspaceRef, query: string) => void;
}

export const useFileFilterStore = create<FileFilterState>()((set) => ({
  queryByWorkspaceKey: {},
  setQuery: (workspace, query) =>
    set((state) => ({
      queryByWorkspaceKey: { ...state.queryByWorkspaceKey, [workspace.key]: query },
    })),
}));
