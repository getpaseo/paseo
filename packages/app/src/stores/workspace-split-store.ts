import AsyncStorage from "@react-native-async-storage/async-storage";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { z } from "zod";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";
import type { ActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import {
  followActiveWorkspace,
  normalizeWorkspaceSplitSizes,
  openWorkspaceInSplit,
  placeWorkspaceInSplit,
  removeWorkspaceFromSplit,
  type WorkspaceSplit,
  type WorkspaceSplitDropTarget,
} from "@/screens/workspace/workspace-split-view";

const WORKSPACE_SPLIT_STORAGE_KEY = "workspace-split";
const WORKSPACE_SPLIT_STORE_VERSION = 2;

const WorkspaceSelectionSchema = z.strictObject({
  serverId: z.string().min(1),
  workspaceId: z.string().min(1),
});

const WorkspaceSplitPersistedStateSchema = z.strictObject({
  split: z
    .strictObject({
      workspaces: z.array(WorkspaceSelectionSchema),
      sizes: z.array(z.number()),
    })
    .nullable(),
});

type WorkspaceSplitPersistedState = z.infer<typeof WorkspaceSplitPersistedStateSchema>;

interface WorkspaceSplitStoreState {
  split: WorkspaceSplit | null;
  openInSplitView: (input: {
    active: ActiveWorkspaceSelection | null;
    target: ActiveWorkspaceSelection;
  }) => void;
  place: (input: {
    active: ActiveWorkspaceSelection | null;
    target: ActiveWorkspaceSelection;
    drop: WorkspaceSplitDropTarget;
  }) => void;
  followActive: (input: {
    previous: ActiveWorkspaceSelection | null;
    next: ActiveWorkspaceSelection | null;
  }) => void;
  removeWorkspace: (selection: ActiveWorkspaceSelection) => void;
  setSizes: (sizes: number[]) => void;
  close: () => void;
}

function changed(
  state: WorkspaceSplitStoreState,
  split: WorkspaceSplit | null,
): Partial<WorkspaceSplitStoreState> {
  return split === state.split ? state : { split };
}

export const useWorkspaceSplitStore = create<WorkspaceSplitStoreState>()(
  persist(
    (set) => ({
      split: null,
      openInSplitView: ({ active, target }) =>
        set((state) =>
          changed(state, openWorkspaceInSplit({ split: state.split, active, target })),
        ),
      place: ({ active, target, drop }) =>
        set((state) =>
          changed(state, placeWorkspaceInSplit({ split: state.split, active, target, drop })),
        ),
      followActive: ({ previous, next }) =>
        set((state) =>
          changed(state, followActiveWorkspace({ split: state.split, previous, next })),
        ),
      removeWorkspace: (selection) =>
        set((state) => changed(state, removeWorkspaceFromSplit(state.split, selection))),
      setSizes: (sizes) =>
        set((state) =>
          state.split
            ? {
                split: {
                  ...state.split,
                  sizes: normalizeWorkspaceSplitSizes(sizes, state.split.workspaces.length),
                },
              }
            : state,
        ),
      close: () => set({ split: null }),
    }),
    {
      name: WORKSPACE_SPLIT_STORAGE_KEY,
      version: WORKSPACE_SPLIT_STORE_VERSION,
      storage: createValidatedPersistStorage<WorkspaceSplitPersistedState>(
        AsyncStorage,
        WorkspaceSplitPersistedStateSchema,
      ),
      partialize: (state): WorkspaceSplitPersistedState => ({ split: state.split }),
    },
  ),
);
