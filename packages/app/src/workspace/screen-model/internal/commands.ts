import type { JsonValue } from "@getpaseo/protocol/agent-types";
import {
  findPaneById,
  findPaneContainingTab,
  FOCUSED_PANE_PLACEMENT,
  type OpenWorkspaceTabInput,
  type WorkspaceLayout,
  type WorkspaceTabPlacement,
} from "@/stores/workspace-layout-store";
import { findAdjacentPane } from "@/utils/split-navigation";
import type { BulkCloseScope } from "@/workspace-tabs/close";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import type { WorkspaceRef } from "@/workspace/ref";

export type PaneDirection = "left" | "right" | "up" | "down";

export interface SplitPaneCommandInput {
  tabId: string;
  targetPaneId: string;
  position: "left" | "right" | "top" | "bottom";
  newPaneShare?: number;
}

export interface SplitPaneEmptyCommandInput {
  targetPaneId: string;
  position: "left" | "right" | "top" | "bottom";
  newPaneShare?: number;
  focus?: boolean;
}

export interface OpenTabOptions {
  placement?: WorkspaceTabPlacement;
  parentTabId?: string;
  state?: JsonValue;
}

export interface CreateTabOptions {
  placement?: WorkspaceTabPlacement;
  state?: JsonValue;
}

/** Layout store slice consumed by workspace tab and pane commands. */
export interface WorkspaceLayoutStoreSnapshot {
  layoutByWorkspace: Record<string, WorkspaceLayout>;
  focusRestorationByWorkspace: Record<string, { restorePaneId: string | null } | undefined>;
  openTab: (input: OpenWorkspaceTabInput) => string | null;
  replaceTab: (
    workspaceKey: string,
    tabId: string,
    target: WorkspaceTabTarget,
    state?: JsonValue,
  ) => string | null;
  setTabState: (workspaceKey: string, tabId: string, state: JsonValue | undefined) => void;
  selectTabInPane: (workspaceKey: string, paneId: string, tabId: string) => void;
  focusPane: (workspaceKey: string, paneId: string) => void;
  splitPane: (workspaceKey: string, input: SplitPaneCommandInput) => string | null;
  splitPaneEmpty: (workspaceKey: string, input: SplitPaneEmptyCommandInput) => string | null;
  moveTabToPane: (workspaceKey: string, tabId: string, toPaneId: string) => void;
  resizeSplit: (workspaceKey: string, groupId: string, sizes: number[]) => void;
  reorderTabsInPane: (workspaceKey: string, paneId: string, tabIds: string[]) => void;
}

export interface WorkspaceLayoutStoreApi {
  getState(): WorkspaceLayoutStoreSnapshot;
}

/** Tab and pane close/reopen capability supplied by the host environment. */
export interface WorkspaceTabCloseHost {
  closeTab(workspaceKey: string, tabId: string): Promise<boolean>;
  closeTabs(
    workspaceKey: string,
    tabIds: readonly string[],
    scope: BulkCloseScope,
  ): Promise<boolean>;
  closePane(workspaceKey: string, paneId: string): Promise<boolean>;
  reopenClosedTab(workspaceKey: string): Promise<boolean>;
}

/** External capabilities required by a `WorkspaceScreenModel`. */
export interface WorkspaceHostPort {
  /** Layout store. Production passes `useWorkspaceLayoutStore`; tests pass `createWorkspaceLayoutStore(...)`. */
  layout: WorkspaceLayoutStoreApi;
  /** Reveals a tab in the workspace and synchronizes compact overlays when applicable. */
  revealTab(workspaceKey: string, tabId: string): string | null;
  /** Guarded tab/pane close and reopen operations. */
  tabs: WorkspaceTabCloseHost;
  /** Called on user-initiated commands to relinquish an in-flight workspace switch cover. */
  onUserAction(): void;
  /** Schedules a callback on the next animation frame and returns a cancellation function. */
  scheduleNextFrame(callback: () => void): () => void;
}

export interface WorkspaceTabCommands {
  open(target: WorkspaceTabTarget, options?: OpenTabOptions): string | null;
  openInBackground(target: WorkspaceTabTarget, placement?: WorkspaceTabPlacement): string | null;
  create(target: WorkspaceTabTarget, options?: CreateTabOptions): string | null;
  openNewTab(input?: { paneId?: string }): string | null;
  replace(tabId: string, target: WorkspaceTabTarget, state?: JsonValue): string | null;
  setState(tabId: string, state: JsonValue | undefined): void;
  reveal(tabId: string): void;
  selectInPane(paneId: string, tabId: string): void;
  close(tabId: string): Promise<void>;
  closeMany(tabIds: readonly string[], scope: BulkCloseScope): Promise<void>;
  closeOthers(tabId: string, paneId?: string): Promise<void>;
  closeToLeft(tabId: string, paneId?: string): Promise<void>;
  closeToRight(tabId: string, paneId?: string): Promise<void>;
  reopenClosed(): Promise<void>;
  reorder(paneId: string, tabIds: string[]): void;
}

export interface WorkspacePaneCommands {
  focus(paneId: string): void;
  focusAdjacent(direction: PaneDirection): string | null;
  split(input: SplitPaneCommandInput): string | null;
  splitEmpty(input: SplitPaneEmptyCommandInput): string | null;
  close(paneId: string): Promise<void>;
  resize(groupId: string, sizes: number[]): void;
  moveTab(tabId: string, toPaneId: string): void;
  moveActiveTabAdjacent(direction: PaneDirection): boolean;
}

export interface WorkspaceCommands {
  readonly tabs: WorkspaceTabCommands;
  readonly panes: WorkspacePaneCommands;
}

function paneLocalPlacement(paneId: string | null | undefined): WorkspaceTabPlacement {
  return paneId ? { mode: "pane", paneId } : FOCUSED_PANE_PLACEMENT;
}

export function createWorkspaceCommands(
  workspace: WorkspaceRef,
  host: WorkspaceHostPort,
): { commands: WorkspaceCommands; dispose: () => void } {
  const workspaceKey = workspace.key;
  let paneFocusSuppressed = false;
  let cancelScheduledFocusUnsuppress: (() => void) | null = null;

  function suppressPaneFocusForOneFrame(): void {
    cancelScheduledFocusUnsuppress?.();
    paneFocusSuppressed = true;
    cancelScheduledFocusUnsuppress = host.scheduleNextFrame(() => {
      cancelScheduledFocusUnsuppress = null;
      paneFocusSuppressed = false;
    });
  }

  function resolvePaneTabIds(tabId: string, paneId?: string): string[] | null {
    const layout = host.layout.getState().layoutByWorkspace[workspaceKey];
    if (!layout) {
      return null;
    }
    const pane = paneId
      ? findPaneById(layout.root, paneId)
      : findPaneContainingTab(layout.root, tabId);
    if (!pane) {
      return null;
    }
    return pane.tabIds;
  }

  function resolveFocusedPaneId(state: WorkspaceLayoutStoreSnapshot): string | null {
    const layout = state.layoutByWorkspace[workspaceKey];
    if (!layout) {
      return null;
    }
    return (
      layout.focusedPaneId ?? state.focusRestorationByWorkspace[workspaceKey]?.restorePaneId ?? null
    );
  }

  const tabs: WorkspaceTabCommands = {
    open(target, options) {
      return host.layout.getState().openTab({
        workspaceKey,
        target,
        intent: "reveal",
        ...(options?.placement ? { placement: options.placement } : {}),
        ...(options?.parentTabId ? { parentTabId: options.parentTabId } : {}),
        ...(options?.state !== undefined ? { state: options.state } : {}),
      });
    },
    openInBackground(target, placement) {
      return host.layout.getState().openTab({
        workspaceKey,
        target,
        intent: "background",
        ...(placement ? { placement } : {}),
      });
    },
    create(target, options) {
      return host.layout.getState().openTab({
        workspaceKey,
        target,
        intent: "new",
        ...(options?.placement ? { placement: options.placement } : {}),
        ...(options?.state !== undefined ? { state: options.state } : {}),
      });
    },
    openNewTab(input) {
      host.onUserAction();
      return host.layout.getState().openTab({
        workspaceKey,
        target: { kind: "new_tab" },
        intent: "new",
        placement: paneLocalPlacement(input?.paneId),
      });
    },
    replace(tabId, target, state) {
      return host.layout.getState().replaceTab(workspaceKey, tabId, target, state);
    },
    setState(tabId, state) {
      host.layout.getState().setTabState(workspaceKey, tabId, state);
    },
    reveal(tabId) {
      if (!tabId) {
        return;
      }
      host.onUserAction();
      host.revealTab(workspaceKey, tabId);
    },
    selectInPane(paneId, tabId) {
      host.onUserAction();
      host.layout.getState().selectTabInPane(workspaceKey, paneId, tabId);
    },
    async close(tabId) {
      host.onUserAction();
      await host.tabs.closeTab(workspaceKey, tabId);
    },
    async closeMany(tabIds, scope) {
      if (tabIds.length === 0) {
        return;
      }
      await host.tabs.closeTabs(workspaceKey, tabIds, scope);
    },
    async closeOthers(tabId, paneId) {
      const paneTabIds = resolvePaneTabIds(tabId, paneId);
      if (!paneTabIds || !paneTabIds.includes(tabId)) {
        return;
      }
      const others = paneTabIds.filter((id) => id !== tabId);
      if (others.length === 0) {
        return;
      }
      await host.tabs.closeTabs(workspaceKey, others, "others");
    },
    async closeToLeft(tabId, paneId) {
      const paneTabIds = resolvePaneTabIds(tabId, paneId);
      if (!paneTabIds) {
        return;
      }
      const index = paneTabIds.indexOf(tabId);
      if (index <= 0) {
        return;
      }
      await host.tabs.closeTabs(workspaceKey, paneTabIds.slice(0, index), "left");
    },
    async closeToRight(tabId, paneId) {
      const paneTabIds = resolvePaneTabIds(tabId, paneId);
      if (!paneTabIds) {
        return;
      }
      const index = paneTabIds.indexOf(tabId);
      if (index < 0 || index >= paneTabIds.length - 1) {
        return;
      }
      await host.tabs.closeTabs(workspaceKey, paneTabIds.slice(index + 1), "right");
    },
    async reopenClosed() {
      await host.tabs.reopenClosedTab(workspaceKey);
    },
    reorder(paneId, tabIds) {
      host.layout.getState().reorderTabsInPane(workspaceKey, paneId, tabIds);
    },
  };

  const panes: WorkspacePaneCommands = {
    focus(paneId) {
      if (paneFocusSuppressed) {
        return;
      }
      host.layout.getState().focusPane(workspaceKey, paneId);
    },
    focusAdjacent(direction) {
      const state = host.layout.getState();
      const layout = state.layoutByWorkspace[workspaceKey];
      const focusedPaneId = resolveFocusedPaneId(state);
      if (!layout || !focusedPaneId) {
        return null;
      }
      const adjacentPaneId = findAdjacentPane(layout.root, focusedPaneId, direction);
      if (!adjacentPaneId) {
        return null;
      }
      state.focusPane(workspaceKey, adjacentPaneId);
      return adjacentPaneId;
    },
    split(input) {
      return host.layout.getState().splitPane(workspaceKey, input);
    },
    splitEmpty(input) {
      return host.layout.getState().splitPaneEmpty(workspaceKey, input);
    },
    async close(paneId) {
      await host.tabs.closePane(workspaceKey, paneId);
    },
    resize(groupId, sizes) {
      host.layout.getState().resizeSplit(workspaceKey, groupId, sizes);
    },
    moveTab(tabId, toPaneId) {
      host.layout.getState().moveTabToPane(workspaceKey, tabId, toPaneId);
    },
    moveActiveTabAdjacent(direction) {
      const state = host.layout.getState();
      const layout = state.layoutByWorkspace[workspaceKey];
      const focusedPaneId = resolveFocusedPaneId(state);
      if (!layout || !focusedPaneId) {
        return false;
      }
      const focusedPane = findPaneById(layout.root, focusedPaneId);
      if (!focusedPane) {
        return false;
      }
      const activeTabId =
        focusedPane.focusedTabId && focusedPane.tabIds.includes(focusedPane.focusedTabId)
          ? focusedPane.focusedTabId
          : (focusedPane.tabIds[0] ?? null);
      const adjacentPaneId = findAdjacentPane(layout.root, focusedPane.id, direction);
      if (!activeTabId || !adjacentPaneId) {
        return false;
      }
      suppressPaneFocusForOneFrame();
      state.moveTabToPane(workspaceKey, activeTabId, adjacentPaneId);
      return true;
    },
  };

  function dispose(): void {
    cancelScheduledFocusUnsuppress?.();
    cancelScheduledFocusUnsuppress = null;
    paneFocusSuppressed = false;
  }

  return {
    commands: { tabs, panes },
    dispose,
  };
}
