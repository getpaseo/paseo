import { z } from "zod";

export type MobilePanelView = "agent" | "agent-list" | "file-explorer";

export interface MobilePanelSelection {
  target: MobilePanelView;
  revision: number;
}

export interface DesktopSidebarState {
  agentListOpen: boolean;
  focusModeEnabled: boolean;
}

export type SortOption = "name" | "modified" | "size";

export const DEFAULT_SIDEBAR_WIDTH = 320;
export const MIN_SIDEBAR_WIDTH = 200;
export const MAX_SIDEBAR_WIDTH = 600;

export const DEFAULT_TREE_RAIL_WIDTH = 260;
export const MIN_TREE_RAIL_WIDTH = 180;
export const MAX_TREE_RAIL_WIDTH = 600;

export interface PanelLayoutInput {
  isCompact: boolean;
}

/** Sidebar presentation; suspended retains an overlay while Settings covers it. */
export type LeftSidebarPresentation = "overlay" | "dock" | "hidden" | "suspended";

/** The panels app chrome presents, which decide the mobile panel targets that can stay selected. */
export interface PanelLayout extends PanelLayoutInput {
  leftSidebar: LeftSidebarPresentation;
  /** A wide layout has room to dock the sidebar beside the workspace. */
  dockFits?: boolean;
}

export interface PanelCoreState {
  mobilePanel: MobilePanelSelection;
  desktop: DesktopSidebarState;
  layout?: PanelLayout;
}

/**
 * Opening the sidebar shows the overlay on compact layouts, and on wide layouts whose dock has no
 * room beside the workspace; otherwise it docks. Toggling the dock preference there would change
 * nothing on screen.
 */
export function opensAgentListAsOverlay(state: PanelCoreState, input: PanelLayoutInput): boolean {
  if (input.isCompact) return true;
  return state.layout?.leftSidebar === "overlay" && state.layout.dockFits === false;
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.max(min, Math.min(max, value));
}

export function clampSidebarWidth(width: number): number {
  return clampNumber(width, MIN_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH);
}

export function clampTreeRailWidth(width: number): number {
  return clampNumber(width, MIN_TREE_RAIL_WIDTH, MAX_TREE_RAIL_WIDTH);
}

export function selectIsAgentListOpen(state: PanelCoreState, input: PanelLayoutInput): boolean {
  return opensAgentListAsOverlay(state, input)
    ? state.mobilePanel.target === "agent-list"
    : state.desktop.agentListOpen;
}

/**
 * The overlay explorer exists only on compact layouts. Wider layouts render the
 * explorer as workspace tabs — see `@/workspace-tabs/explorer-surface`.
 */
export function selectIsCompactFileExplorerOpen(state: PanelCoreState): boolean {
  return state.mobilePanel.target === "file-explorer";
}

export function setMobilePanelTarget(
  selection: MobilePanelSelection,
  target: MobilePanelView,
): MobilePanelSelection {
  if (selection.target === target) {
    return selection;
  }
  return { target, revision: selection.revision + 1 };
}

/**
 * Only an overlay or suspended sidebar holds `agent-list`. A docked or hidden sidebar drops it, so
 * a stale target cannot resurface the overlay on the next collapse. Always invalidate in-flight
 * gestures, even when an opening swipe has not committed `agent-list` yet.
 */
export function dropOverlayAgentList(selection: MobilePanelSelection): MobilePanelSelection {
  return {
    target: selection.target === "agent-list" ? "agent" : selection.target,
    revision: selection.revision + 1,
  };
}

/**
 * Keeps only the targets the layout presents. The `file-explorer` target exists on compact layouts
 * only; a wide layout docks the Explorer instead, and a stale target there would block the
 * navigation swipe, which begins only from `agent`.
 */
export function reconcileMobilePanel(
  selection: MobilePanelSelection,
  layout: PanelLayout,
): MobilePanelSelection {
  const sidebarReconciled =
    layout.leftSidebar === "overlay" || layout.leftSidebar === "suspended"
      ? selection
      : dropOverlayAgentList(selection);
  if (!layout.isCompact && sidebarReconciled.target === "file-explorer") {
    return setMobilePanelTarget(sidebarReconciled, "agent");
  }
  return sidebarReconciled;
}

const ExplorerTabSchema = z.enum(["changes", "files", "pr"]);
const DesktopSidebarStorageSchema = z.strictObject({
  agentListOpen: z.boolean().optional(),
  focusModeEnabled: z.boolean().optional(),
  zoomed: z.boolean().optional(),
  focused: z.boolean().optional(),
  // Accepted only so migration can discard the former docked explorer sidebar.
  // The schema is strict and a parse failure drops the whole entry, so removing
  // this key outright would wipe every upgrading user's panel state.
  fileExplorerOpen: z.boolean().optional(),
});

export const PanelPersistedStateSchema = z.strictObject({
  mobileView: z.enum(["agent", "agent-list", "file-explorer"]).optional(),
  mobilePanel: z
    .strictObject({
      target: z.enum(["agent", "agent-list", "file-explorer"]),
      revision: z.number().int().nonnegative(),
    })
    .optional(),
  desktop: DesktopSidebarStorageSchema.optional(),
  explorerTab: ExplorerTabSchema.optional(),
  explorerTabByCheckout: z.record(z.string(), ExplorerTabSchema).optional(),
  expandedPathsByWorkspace: z.record(z.string(), z.array(z.string())).optional(),
  // Accepted only so migration can discard the former per-file diff expansion state.
  diffExpandedPathsByWorkspace: z.record(z.string(), z.array(z.string())).optional(),
  diffCollapsedFoldersByWorkspace: z.record(z.string(), z.array(z.string())).optional(),
  collapsedFilePathsByWorkspace: z.record(z.string(), z.array(z.string())).optional(),
  sidebarWidth: z.number().optional(),
  // Accepted only so migration can discard the former docked explorer sidebar width.
  explorerWidth: z.number().optional(),
  explorerSortOption: z.enum(["name", "modified", "size"]).optional(),
  explorerShowHiddenFiles: z.boolean().optional(),
  explorerFilesSplitRatio: z.number().optional(),
  treeRailWidth: z.number().optional(),
  fileTreeVisible: z.boolean().optional(),
});

type MigratablePanelState = z.infer<typeof PanelPersistedStateSchema>;

function migratePanelDesktopFocusMode(state: MigratablePanelState): void {
  const desktop = state.desktop;
  if (!desktop) {
    return;
  }
  if ("zoomed" in desktop) {
    desktop.focusModeEnabled = desktop.zoomed;
    delete desktop.zoomed;
  }
  if ("focused" in desktop) {
    desktop.focusModeEnabled = desktop.focused;
    delete desktop.focused;
  }
  if (typeof desktop.focusModeEnabled !== "boolean") {
    desktop.focusModeEnabled = false;
  }
}

// v16 narrowed the rail. Existing installs almost all carry the old 320 default,
// so the reset is what makes the narrower rail visible to anyone but a new user.
function migrateTreeRailWidth(state: MigratablePanelState, version: number): void {
  if (version < 16 || typeof state.treeRailWidth !== "number") {
    delete state.explorerFilesSplitRatio;
    state.treeRailWidth = DEFAULT_TREE_RAIL_WIDTH;
    return;
  }
  state.treeRailWidth = clampTreeRailWidth(state.treeRailWidth);
}

export function migratePanelState(persistedState: unknown, version: number): MigratablePanelState {
  const result = PanelPersistedStateSchema.safeParse(persistedState);
  const state: MigratablePanelState = result.success ? result.data : {};

  // The docked explorer sidebar is gone; wider layouts render the explorer as
  // workspace tabs. Left behind, `fileExplorerOpen` kept drawing a sidebar that
  // nothing could close.
  delete state.explorerWidth;
  if (state.desktop) {
    delete state.desktop.fileExplorerOpen;
  }
  delete state.explorerTab;
  delete state.explorerTabByCheckout;
  if (version < 8) {
    migratePanelDesktopFocusMode(state);
  }
  if (version < 6 || typeof state.sidebarWidth !== "number") {
    state.sidebarWidth = DEFAULT_SIDEBAR_WIDTH;
  }
  if (
    version < 9 ||
    typeof state.expandedPathsByWorkspace !== "object" ||
    !state.expandedPathsByWorkspace
  ) {
    state.expandedPathsByWorkspace = {};
  }
  delete state.diffExpandedPathsByWorkspace;
  if (
    version < 12 ||
    typeof state.diffCollapsedFoldersByWorkspace !== "object" ||
    !state.diffCollapsedFoldersByWorkspace
  ) {
    state.diffCollapsedFoldersByWorkspace = {};
  }
  if (
    typeof state.collapsedFilePathsByWorkspace !== "object" ||
    !state.collapsedFilePathsByWorkspace
  ) {
    state.collapsedFilePathsByWorkspace = {};
  }
  if (typeof state.explorerShowHiddenFiles !== "boolean") {
    state.explorerShowHiddenFiles = true;
  }
  migrateTreeRailWidth(state, version);
  if (typeof state.fileTreeVisible !== "boolean") {
    state.fileTreeVisible = true;
  }
  if (version < 12) {
    // Compact panel position is transient UI state. Cold starts always begin
    // at content, regardless of what an older version persisted.
    delete state.mobileView;
    delete state.mobilePanel;
  }

  return state;
}
