import type { JsonValue } from "@getpaseo/protocol/agent-types";
import {
  deriveWorkspacePaneState,
  type WorkspacePaneState,
} from "@/screens/workspace/workspace-pane-state";
import {
  collectAllTabs,
  findPaneById,
  findPaneContainingTab,
  paneLocalPlacement,
  selectExplorerSidebarPaneId,
  selectFocusedPaneId,
  type WorkspaceLayout,
  type WorkspaceLayoutStore,
  type WorkspaceTabPlacement,
} from "@/stores/workspace-layout-store";
import { findAdjacentPane } from "@/utils/split-navigation";
import type { OpenInSidePaneSource } from "@/workspace-tabs/open-beside";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import type { WorkspaceRef } from "@/workspace/ref";
import { createWorkspaceCopyCommands, type WorkspaceCopyCommands } from "./copy-commands";
import { createWorkspaceCreateCommands, type WorkspaceCreateCommands } from "./create-commands";
import {
  createWorkspaceExplorerCommands,
  type WorkspaceExplorerCommands,
} from "./explorer-commands";
import { createWorkspaceFileCommands, type WorkspaceFileCommands } from "./files-commands";
import type { WorkspaceHostPort, WorkspaceLayoutStoreSnapshot, WorkspaceScreenLive } from "./host";
import type { MainPaneHistory } from "./main-pane-history";
import type { PendingCreations } from "./pending-creations";

export type PaneDirection = "left" | "right" | "up" | "down";

export type SplitPaneCommandInput = Parameters<WorkspaceLayoutStore["splitPane"]>[1];

export type SplitPaneEmptyCommandInput = Parameters<WorkspaceLayoutStore["splitPaneEmpty"]>[1];

export interface OpenTabOptions {
  placement?: WorkspaceTabPlacement;
  parentTabId?: string;
  state?: JsonValue;
}

export interface CreateTabOptions {
  placement?: WorkspaceTabPlacement;
  state?: JsonValue;
}

export interface WorkspaceTabCommands {
  open(target: WorkspaceTabTarget, options?: OpenTabOptions): string | null;
  openInBackground(target: WorkspaceTabTarget, placement?: WorkspaceTabPlacement): string | null;
  /** Opens a target a list or tree points at, reusing the destination pane's preview tab. */
  openPreview(target: WorkspaceTabTarget, source: OpenInSidePaneSource): void;
  /** Opens a target in the side pane, as a child of the tab that asked. */
  openBeside(target: WorkspaceTabTarget, parentTabId: string): void;
  create(target: WorkspaceTabTarget, options?: CreateTabOptions): string | null;
  openNewTab(input?: { paneId?: string }): string | null;
  replace(tabId: string, target: WorkspaceTabTarget, state?: JsonValue): string | null;
  setState(tabId: string, state: JsonValue | undefined): void;
  reveal(tabId: string): void;
  selectInPane(paneId: string, tabId: string): void;
  close(tabId: string): Promise<void>;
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
  readonly create: WorkspaceCreateCommands;
  readonly files: WorkspaceFileCommands;
  readonly explorer: WorkspaceExplorerCommands;
  readonly copy: WorkspaceCopyCommands;
}

export function createWorkspaceCommands(
  workspace: WorkspaceRef,
  host: WorkspaceHostPort,
  /** What the mounted screen last published, or null when none is bound. */
  live: () => WorkspaceScreenLive | null,
  mainPanes: Pick<MainPaneHistory, "lastPaneId">,
  pendingCreations: PendingCreations,
): {
  commands: WorkspaceCommands;
  dispose: () => void;
} {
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
    const pane =
      paneId !== undefined
        ? findPaneById(layout.root, paneId)
        : findPaneContainingTab(layout.root, tabId);
    if (!pane) {
      return null;
    }
    const paneState = deriveWorkspacePaneState({
      pane,
      tabs: collectAllTabs(layout.root),
    });
    return paneState.tabs.map((tab) => tab.descriptor.tabId);
  }

  function resolveFocusedPaneState(
    state: WorkspaceLayoutStoreSnapshot,
  ): { layout: WorkspaceLayout; paneState: WorkspacePaneState } | null {
    const layout = state.layoutByWorkspace[workspaceKey];
    if (!layout) {
      return null;
    }
    const paneState = deriveWorkspacePaneState({
      layout,
      paneId: selectFocusedPaneId(state, workspaceKey),
      tabs: collectAllTabs(layout.root),
    });
    if (!paneState.pane) {
      return null;
    }
    return { layout, paneState };
  }

  const pendingTerminals = {
    has: (terminalId: string) => pendingCreations.get(terminalId) !== null,
    cancel: pendingCreations.cancel,
  };

  function findTabTarget(tabId: string): WorkspaceTabTarget | null {
    const layout = host.layout.getState().layoutByWorkspace[workspaceKey];
    if (!layout) {
      return null;
    }
    return collectAllTabs(layout.root).find((tab) => tab.tabId === tabId)?.target ?? null;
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
    openPreview(target, source) {
      const screen = live();
      if (!screen) {
        return;
      }
      host.openTarget.preview({
        workspaceKey,
        target,
        source,
        preferences: screen.openInSidePane,
        lastMainPaneId: mainPanes.lastPaneId(),
        explorerSidebarPaneId: selectExplorerSidebarPaneId(host.layout.getState(), workspaceKey),
      });
    },
    openBeside(target, parentTabId) {
      host.openTarget.beside({ workspaceKey, target, parentTabId });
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
      const target = findTabTarget(tabId);
      if (target?.kind === "terminal" && pendingTerminals.has(target.terminalId)) {
        host.layout.getState().closeTab(workspaceKey, tabId);
        pendingTerminals.cancel(target.terminalId);
        return;
      }
      await host.tabs.closeTab(workspaceKey, tabId);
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
      await host.tabs.closeTabs(workspaceKey, others, "others", { pendingTerminals });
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
      await host.tabs.closeTabs(workspaceKey, paneTabIds.slice(0, index), "left", {
        pendingTerminals,
      });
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
      await host.tabs.closeTabs(workspaceKey, paneTabIds.slice(index + 1), "right", {
        pendingTerminals,
      });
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
      const resolved = resolveFocusedPaneState(state);
      if (!resolved?.paneState.pane) {
        return null;
      }
      const adjacentPaneId = findAdjacentPane(
        resolved.layout.root,
        resolved.paneState.pane.id,
        direction,
      );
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
      await host.tabs.closePane(workspaceKey, paneId, { pendingTerminals });
    },
    resize(groupId, sizes) {
      host.layout.getState().resizeSplit(workspaceKey, groupId, sizes);
    },
    moveTab(tabId, toPaneId) {
      host.layout.getState().moveTabToPane(workspaceKey, tabId, toPaneId);
    },
    moveActiveTabAdjacent(direction) {
      const state = host.layout.getState();
      const resolved = resolveFocusedPaneState(state);
      const focusedPane = resolved?.paneState.pane;
      const activeTabId = resolved?.paneState.activeTabId;
      if (!resolved || !focusedPane || !activeTabId) {
        return false;
      }
      const adjacentPaneId = findAdjacentPane(resolved.layout.root, focusedPane.id, direction);
      if (!adjacentPaneId) {
        return false;
      }
      suppressPaneFocusForOneFrame();
      state.moveTabToPane(workspaceKey, activeTabId, adjacentPaneId);
      return true;
    },
  };

  const context = {
    workspaceKey,
    serverId: workspace.serverId,
    host,
    commands: { tabs, panes },
    pendingCreations,
    live,
  };

  function dispose(): void {
    cancelScheduledFocusUnsuppress?.();
    cancelScheduledFocusUnsuppress = null;
    paneFocusSuppressed = false;
  }

  return {
    commands: {
      tabs,
      panes,
      create: createWorkspaceCreateCommands(context),
      files: createWorkspaceFileCommands(context),
      explorer: createWorkspaceExplorerCommands(context),
      copy: createWorkspaceCopyCommands(context),
    },
    dispose,
  };
}
