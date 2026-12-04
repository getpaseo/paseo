import AsyncStorage from "@react-native-async-storage/async-storage";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { z } from "zod";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";
import type { ActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import {
  clampWorkspaceSplitFraction,
  followActiveWorkspace,
  openWorkspaceBeside,
  placeWorkspaceInSplit,
  removeWorkspaceFromSplit,
  type WorkspaceSplit,
  type WorkspaceSplitSide,
} from "@/screens/workspace/workspace-split-view";

const WORKSPACE_SPLIT_STORAGE_KEY = "workspace-split";
const WORKSPACE_SPLIT_STORE_VERSION = 1;

const WorkspaceSelectionSchema = z.strictObject({
  serverId: z.string().min(1),
  workspaceId: z.string().min(1),
});

const WorkspaceSplitPersistedStateSchema = z.strictObject({
  split: z
    .strictObject({
      left: WorkspaceSelectionSchema,
      right: WorkspaceSelectionSchema,
      leftFraction: z.number(),
    })
    .nullable(),
});

type WorkspaceSplitPersistedState = z.infer<typeof WorkspaceSplitPersistedStateSchema>;

interface WorkspaceSplitStoreState {
  split: WorkspaceSplit | null;
  openBeside: (input: {
    active: ActiveWorkspaceSelection | null;
    target: ActiveWorkspaceSelection;
  }) => void;
  place: (input: {
    active: ActiveWorkspaceSelection | null;
    target: ActiveWorkspaceSelection;
    side: WorkspaceSplitSide;
  }) => void;
  followActive: (input: {
    previous: ActiveWorkspaceSelection | null;
    next: ActiveWorkspaceSelection | null;
  }) => void;
  removeWorkspace: (selection: ActiveWorkspaceSelection) => void;
  setLeftFraction: (fraction: number) => void;
  close: () => void;
}

export const useWorkspaceSplitStore = create<WorkspaceSplitStoreState>()(
  persist(
    (set) => ({
      split: null,
      openBeside: ({ active, target }) =>
        set((state) => ({ split: openWorkspaceBeside({ split: state.split, active, target }) })),
      place: ({ active, target, side }) =>
        set((state) => {
          const split = placeWorkspaceInSplit({ split: state.split, active, target, side });
          return split === state.split ? state : { split };
        }),
      followActive: ({ previous, next }) =>
        set((state) => {
          const split = followActiveWorkspace({ split: state.split, previous, next });
          return split === state.split ? state : { split };
        }),
      removeWorkspace: (selection) =>
        set((state) => {
          const split = removeWorkspaceFromSplit(state.split, selection);
          return split === state.split ? state : { split };
        }),
      setLeftFraction: (fraction) =>
        set((state) =>
          state.split
            ? { split: { ...state.split, leftFraction: clampWorkspaceSplitFraction(fraction) } }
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
