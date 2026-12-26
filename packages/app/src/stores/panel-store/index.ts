import { create } from "zustand";
import { persist, type StateStorage } from "zustand/middleware";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  clampTreeRailWidth,
  clampSidebarWidth,
  updatePanelPathCatalog,
  DEFAULT_TREE_RAIL_WIDTH,
  dropOverlayAgentList,
  DEFAULT_SIDEBAR_WIDTH,
  MAX_TREE_RAIL_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_TREE_RAIL_WIDTH,
  MIN_SIDEBAR_WIDTH,
  migratePanelState,
  PanelPersistedStateSchema,
  reconcileOverlayTarget,
  selectIsAgentListOpen,
  selectIsCompactFileExplorerOpen,
  setMobilePanelTarget,
  type DesktopSidebarState,
  type MobilePanelView,
  type MobilePanelSelection,
  type PanelLayoutInput,
  type SortOption,
} from "./state";
import { isWeb } from "@/constants/platform";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";
import type { WorkspaceRef } from "@/workspace/ref";
export { selectPresentedMobilePanel } from "./state";
export type {
  DesktopSidebarState,
  LeftSidebarPresentation,
  MobilePanelView,
  MobilePanelSelection,
  PanelLayoutInput,
  SortOption,
} from "./state";
export {
  DEFAULT_TREE_RAIL_WIDTH,
  DEFAULT_SIDEBAR_WIDTH,
  MAX_TREE_RAIL_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_TREE_RAIL_WIDTH,
  MIN_SIDEBAR_WIDTH,
  clampTreeRailWidth,
  selectIsAgentListOpen,
  selectIsCompactFileExplorerOpen,
};

export type ExpandedPathsUpdate = string[] | ((currentPaths: string[]) => string[]);

// COMPAT(workspaceExplorerStateKey): added 2026-12-15, remove after 2027-06-15 once persisted
// `workspace:${workspaceId}` entries have migrated to `WorkspaceRef.key`.
function legacyWorkspaceExpandedPathsKey(workspaceId: string): string {
  return `workspace:${workspaceId}`;
}

export function selectExpandedPathsForWorkspace(
  state: Pick<PanelState, "expandedPathsByWorkspace">,
  workspace: WorkspaceRef,
): string[] | undefined {
  const current = state.expandedPathsByWorkspace[workspace.key];
  if (current !== undefined) {
    return current;
  }
  // COMPAT(workspaceExplorerStateKey): read-side fallback for persisted `workspace:${workspaceId}`
  // keys; remove after 2027-06-15.
  return state.expandedPathsByWorkspace[legacyWorkspaceExpandedPathsKey(workspace.workspaceId)];
}

export interface PanelState {
  // Mobile: React's durable target plus the generation that owns it.
  mobilePanel: MobilePanelSelection;

  // Desktop: independent sidebar toggles
  desktop: DesktopSidebarState;

  // File explorer settings (shared between mobile/desktop)
  expandedPathsByWorkspace: Record<string, string[]>;
  // Changes-view folder tree. Inverted semantics vs the fields above:
  // this stores COLLAPSED directory paths (empty = all folders expanded), keyed
  // by full uncompressed dir path, so folders default to expanded and new
  // folders stay expanded as the diff changes.
  diffCollapsedFoldersByWorkspace: Record<string, string[]>;
  collapsedFilePathsByWorkspace: Record<string, string[]>;
  sidebarWidth: number;
  explorerSortOption: SortOption;
  explorerShowHiddenFiles: boolean;
  treeRailWidth: number;
  // File panel's tree rail. The changes panel keeps its own flag in
  // `useChangesPreferences`; the two rails open and close independently.
  fileTreeVisible: boolean;

  // Actions
  toggleFocusMode: () => void;
  exitFocusMode: () => void;
  closeWorkspaceSidebar: () => void;
  finishWorkspaceClose: (revision: number) => void;
  showMobileAgent: () => void;
  showMobileAgentList: () => void;
  snapMobileAgentList: () => void;
  showMobileFileExplorer: () => void;
  toggleMobileAgentList: () => void;
  openDesktopAgentList: () => void;
  closeDesktopAgentList: () => void;
  toggleDesktopAgentList: () => void;
  openAgentListForLayout: (input: PanelLayoutInput) => void;
  closeAgentListForLayout: (input: PanelLayoutInput) => void;
  toggleAgentListForLayout: (input: PanelLayoutInput) => void;
  reconcileOverlayTarget: (input: {
    allowLeading: boolean;
    allowTrailing: boolean;
    invalidateLeadingGesture: boolean;
  }) => void;

  // File explorer settings actions
  setExpandedPathsForWorkspace: (workspace: WorkspaceRef, paths: ExpandedPathsUpdate) => void;
  setDiffCollapsedFoldersForWorkspace: (workspaceKey: string, dirPaths: string[]) => void;
  setCollapsedFilePathsForWorkspace: (workspaceKey: string, paths: string[]) => void;
  setSidebarWidth: (width: number) => void;
  setExplorerSortOption: (option: SortOption) => void;
  toggleExplorerShowHiddenFiles: () => void;
  setTreeRailWidth: (width: number) => void;
  toggleFileTreeVisible: () => void;
}

const DEFAULT_DESKTOP_OPEN = isWeb;

function setMobilePanelTargetPatch(
  state: PanelState,
  target: MobilePanelView,
  options?: { immediate?: boolean },
): PanelState | Pick<PanelState, "mobilePanel"> {
  const mobilePanel = setMobilePanelTarget(state.mobilePanel, target, options);
  return mobilePanel === state.mobilePanel ? state : { mobilePanel };
}

function dockAgentListPatch(state: PanelState): Pick<PanelState, "desktop" | "mobilePanel"> {
  return {
    desktop: { ...state.desktop, agentListOpen: true },
    mobilePanel: dropOverlayAgentList(state.mobilePanel),
  };
}

const PERSISTED_PANEL_SLICES = [
  "desktop",
  "expandedPathsByWorkspace",
  "diffCollapsedFoldersByWorkspace",
  "collapsedFilePathsByWorkspace",
  "sidebarWidth",
  "explorerSortOption",
  "explorerShowHiddenFiles",
  "treeRailWidth",
  "fileTreeVisible",
] as const;

type PanelPersistedProjection = Pick<PanelState, (typeof PERSISTED_PANEL_SLICES)[number]>;

// Zustand persist re-runs partialize after every set, including mobilePanel-only transitions.
// Reusing the previous projection while every persisted slice is the same reference lets
// validated storage skip unchanged writes before validation and serialization.
function createPersistedStateProjection() {
  let previous: { source: PanelState; state: PanelPersistedProjection } | null = null;
  return (source: PanelState): PanelPersistedProjection => {
    const last = previous;
    if (last && PERSISTED_PANEL_SLICES.every((slice) => last.source[slice] === source[slice])) {
      return last.state;
    }
    const state: PanelPersistedProjection = {
      desktop: source.desktop,
      expandedPathsByWorkspace: source.expandedPathsByWorkspace,
      diffCollapsedFoldersByWorkspace: source.diffCollapsedFoldersByWorkspace,
      collapsedFilePathsByWorkspace: source.collapsedFilePathsByWorkspace,
      sidebarWidth: source.sidebarWidth,
      explorerSortOption: source.explorerSortOption,
      explorerShowHiddenFiles: source.explorerShowHiddenFiles,
      treeRailWidth: source.treeRailWidth,
      fileTreeVisible: source.fileTreeVisible,
    };
    previous = { source, state };
    return state;
  };
}

export function createPanelStore(storage: StateStorage = AsyncStorage) {
  return create<PanelState>()(
    persist(
      (set, get) => ({
        // Mobile always starts at agent view
        mobilePanel: { target: "agent", revision: 0 },

        // Desktop defaults based on platform
        desktop: {
          agentListOpen: DEFAULT_DESKTOP_OPEN,
          focusModeEnabled: false,
        },

        // File explorer defaults
        expandedPathsByWorkspace: {},
        diffCollapsedFoldersByWorkspace: {},
        collapsedFilePathsByWorkspace: {},
        sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
        explorerSortOption: "name",
        explorerShowHiddenFiles: true,
        treeRailWidth: DEFAULT_TREE_RAIL_WIDTH,
        fileTreeVisible: true,

        toggleFocusMode: () =>
          set((state) => ({
            desktop: { ...state.desktop, focusModeEnabled: !state.desktop.focusModeEnabled },
          })),

        exitFocusMode: () => {
          if (!get().desktop.focusModeEnabled) return;
          set((state) =>
            state.desktop.focusModeEnabled
              ? { desktop: { ...state.desktop, focusModeEnabled: false } }
              : state,
          );
        },

        closeWorkspaceSidebar: () => {
          if (get().mobilePanel.target !== "agent-list") return;
          set((state) => {
            if (state.mobilePanel.target !== "agent-list") return state;
            return {
              mobilePanel: {
                ...setMobilePanelTarget(state.mobilePanel, "agent"),
                closingWorkspaceSidebar: true,
              },
            };
          });
        },
        finishWorkspaceClose: (revision) => {
          const { mobilePanel } = get();
          if (!mobilePanel.closingWorkspaceSidebar || mobilePanel.revision !== revision) return;
          set((state) => {
            if (
              !state.mobilePanel.closingWorkspaceSidebar ||
              state.mobilePanel.revision !== revision
            )
              return state;
            return { mobilePanel: { target: "agent", revision } };
          });
        },
        showMobileAgent: () => {
          if (get().mobilePanel.target === "agent") return;
          set((state) => setMobilePanelTargetPatch(state, "agent"));
        },

        showMobileAgentList: () => {
          if (get().mobilePanel.target === "agent-list") return;
          set((state) => setMobilePanelTargetPatch(state, "agent-list"));
        },
        snapMobileAgentList: () =>
          set((state) => setMobilePanelTargetPatch(state, "agent-list", { immediate: true })),
        showMobileFileExplorer: () => {
          if (get().mobilePanel.target === "file-explorer") return;
          set((state) => setMobilePanelTargetPatch(state, "file-explorer"));
        },

        toggleMobileAgentList: () =>
          set((state) =>
            setMobilePanelTargetPatch(
              state,
              state.mobilePanel.target === "agent-list" ? "agent" : "agent-list",
            ),
          ),

        openDesktopAgentList: () => {
          if (get().desktop.agentListOpen) return;
          set((state) => (state.desktop.agentListOpen ? state : dockAgentListPatch(state)));
        },

        closeDesktopAgentList: () => {
          if (!get().desktop.agentListOpen) return;
          set((state) => {
            if (!state.desktop.agentListOpen) {
              return state;
            }
            return { desktop: { ...state.desktop, agentListOpen: false } };
          });
        },

        toggleDesktopAgentList: () =>
          set((state) =>
            state.desktop.agentListOpen
              ? { desktop: { ...state.desktop, agentListOpen: false } }
              : dockAgentListPatch(state),
          ),

        openAgentListForLayout: ({ isCompact }) => {
          if (isCompact) {
            if (get().mobilePanel.target === "agent-list") return;
          } else if (get().desktop.agentListOpen) {
            return;
          }
          set((state) => {
            if (isCompact) {
              return setMobilePanelTargetPatch(state, "agent-list");
            }
            return state.desktop.agentListOpen ? state : dockAgentListPatch(state);
          });
        },

        closeAgentListForLayout: ({ isCompact }) => {
          if (isCompact) {
            if (get().mobilePanel.target === "agent") return;
          } else if (!get().desktop.agentListOpen) {
            return;
          }
          set((state) => {
            if (isCompact) {
              return setMobilePanelTargetPatch(state, "agent");
            }
            return state.desktop.agentListOpen
              ? { desktop: { ...state.desktop, agentListOpen: false } }
              : state;
          });
        },

        toggleAgentListForLayout: ({ isCompact }) =>
          set((state) => {
            if (isCompact) {
              return setMobilePanelTargetPatch(
                state,
                state.mobilePanel.target === "agent-list" ? "agent" : "agent-list",
              );
            }
            return state.desktop.agentListOpen
              ? { desktop: { ...state.desktop, agentListOpen: false } }
              : dockAgentListPatch(state);
          }),

        reconcileOverlayTarget: (input) => {
          const current = get().mobilePanel;
          if (reconcileOverlayTarget(current, input) === current) return;
          set((state) => {
            const next = reconcileOverlayTarget(state.mobilePanel, input);
            return next === state.mobilePanel ? state : { mobilePanel: next };
          });
        },

        setExpandedPathsForWorkspace: (workspace, paths) => {
          const state = get();
          const catalog = state.expandedPathsByWorkspace;
          const currentPaths = selectExpandedPathsForWorkspace(state, workspace) ?? ["."];
          const nextPaths = typeof paths === "function" ? paths(currentPaths) : paths;
          // COMPAT(workspaceExplorerStateKey): drop the legacy unscoped key once migrated on write;
          // remove after 2027-06-15.
          const legacyKey = legacyWorkspaceExpandedPathsKey(workspace.workspaceId);
          const hasLegacyKey = legacyKey in catalog;
          const updated = updatePanelPathCatalog(catalog, workspace.key, nextPaths);
          if (!updated && !hasLegacyKey) return;
          const expandedPathsByWorkspace = updated ?? { ...catalog };
          if (hasLegacyKey) {
            delete expandedPathsByWorkspace[legacyKey];
          }
          set({ expandedPathsByWorkspace });
        },
        setDiffCollapsedFoldersForWorkspace: (workspaceKey, dirPaths) => {
          const diffCollapsedFoldersByWorkspace = updatePanelPathCatalog(
            get().diffCollapsedFoldersByWorkspace,
            workspaceKey,
            dirPaths,
          );
          if (diffCollapsedFoldersByWorkspace) set({ diffCollapsedFoldersByWorkspace });
        },
        setCollapsedFilePathsForWorkspace: (workspaceKey, paths) => {
          const collapsedFilePathsByWorkspace = updatePanelPathCatalog(
            get().collapsedFilePathsByWorkspace,
            workspaceKey,
            paths,
          );
          if (collapsedFilePathsByWorkspace) set({ collapsedFilePathsByWorkspace });
        },
        setSidebarWidth: (width) => {
          const clamped = clampSidebarWidth(width);
          if (clamped === get().sidebarWidth) return;
          set({ sidebarWidth: clamped });
        },
        setExplorerSortOption: (option) => {
          if (option === get().explorerSortOption) return;
          set({ explorerSortOption: option });
        },
        toggleExplorerShowHiddenFiles: () =>
          set((state) => ({ explorerShowHiddenFiles: !state.explorerShowHiddenFiles })),
        setTreeRailWidth: (width) => {
          const clamped = clampTreeRailWidth(width);
          if (clamped === get().treeRailWidth) return;
          set({ treeRailWidth: clamped });
        },
        toggleFileTreeVisible: () => set((state) => ({ fileTreeVisible: !state.fileTreeVisible })),
      }),
      {
        name: "panel-state",
        version: 17,
        storage: createValidatedPersistStorage(storage, PanelPersistedStateSchema, {
          skipUnchanged: true,
        }),
        migrate: (persistedState, version) => migratePanelState(persistedState, version),
        partialize: createPersistedStateProjection(),
      },
    ),
  );
}

export const usePanelStore = createPanelStore();
