import type { QueryClient } from "@tanstack/react-query";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { createStore } from "zustand/vanilla";
import type { DismissToast } from "@/components/toast-host";
import { getDesktopHost } from "@/desktop/host";
import { removeResidentBrowserWebview } from "@/desktop/browser/resident-webviews";
import { useBrowserStore } from "@/desktop/browser/store";
import type {
  SetAgentArchiveDesiredBatchItem,
  SetAgentArchiveDesiredOptions,
} from "@/runtime/agent-archive-reconciler";
import { i18n } from "@/i18n/i18next";
import { getWorkspacePanelAttributes } from "@/panels/panel-instance-attributes";
import { panelResourceKey, panelSupportsHost } from "@/panels/panel-manifest";
import {
  buildHostTerminalsQueryKey,
  removeTerminalFromPayload,
  type ListTerminalsPayload,
} from "@/screens/workspace/terminals/state";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { hasUnsavedDraft, useDraftStore } from "@/stores/draft-store";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { killTerminal } from "@/terminal/kill-terminal";
import {
  canDismissPaneInLayout,
  collectAllTabs,
  findPaneById,
  findPaneContainingTab,
  FOCUSED_PANE_PLACEMENT,
  selectExplorerSidebarPaneId,
  useWorkspaceLayoutStore,
  type CloseWorkspaceTabTarget,
} from "@/stores/workspace-layout-store";
import { resolveCloseAgentTabPolicy } from "@/subagents/policies";
import type { ConfirmDialogInput } from "@/utils/confirm-dialog";
import { toErrorMessage } from "@/utils/error-messages";
import { parseWorkspaceTabPersistenceKey, type WorkspaceTabTarget } from "@/workspace-tabs/model";
import {
  buildBulkCloseConfirmationMessage,
  classifyBulkClosableTabs,
  closeBulkWorkspaceTabs,
  type BulkCloseConfirmationLabels,
} from "./bulk";
import {
  createClosedWorkspaceTabsStore,
  isRecoverableClosedTabTarget,
  type ClosedWorkspaceTabEntry,
} from "./closed-tabs";

/** What closing a tab needs from the app around it. */
export interface WorkspaceTabClosePorts {
  confirm: (input: ConfirmDialogInput) => Promise<boolean>;
  reportError: (message: string) => void;
  reportWarning?: (message: string) => void;
  getClient: (serverId: string) => Pick<DaemonClient, "killTerminal" | "closeItems"> | null;
  setAgentArchiveDesired: (
    serverId: string,
    agentId: string,
    desired: "active" | "archived",
    options?: SetAgentArchiveDesiredOptions,
  ) => number;
  setAgentArchiveDesiredBatch: (
    items: readonly SetAgentArchiveDesiredBatchItem[],
    options?: { immediate?: boolean },
  ) => void;
  isAgentArchiving: (serverId: string, agentId: string) => boolean;
  showAgentArchivedToast?: (input: {
    count: number;
    onUndo: () => void;
    onDismiss: () => void;
  }) => DismissToast;
  pendingTerminals?: {
    has(workspaceKey: string, terminalId: string): boolean;
    cancel(workspaceKey: string, terminalId: string): void;
  };
  queryClient: QueryClient;
}

/** Which neighbours of a tab are being closed together; picks the prompt's title. */
export type BulkCloseScope = "left" | "right" | "others";

export type ClosingWorkspaceTabs = Readonly<Record<string, ReadonlySet<string> | undefined>>;

const BULK_CLOSE_PROMPTS = {
  left: {
    titleKey: "workspace.tabs.confirmations.closeTabsLeftTitle",
    logLabel: "to the left",
  },
  right: {
    titleKey: "workspace.tabs.confirmations.closeTabsRightTitle",
    logLabel: "to the right",
  },
  others: {
    titleKey: "workspace.tabs.confirmations.closeOtherTabsTitle",
    logLabel: "from close other tabs",
  },
  pane: {
    titleKey: "workspace.tabs.confirmations.closePaneTitle",
    logLabel: "from pane close",
  },
} as const;

function formatBulkCloseMessage(clauses: readonly string[], includesTerminals: boolean): string {
  let summary: string;
  if (clauses.length === 1) {
    summary = i18n.t("workspace.tabs.confirmations.bulk.oneItem", { first: clauses[0] });
  } else if (clauses.length === 2) {
    summary = i18n.t("workspace.tabs.confirmations.bulk.twoItems", {
      first: clauses[0],
      second: clauses[1],
    });
  } else {
    summary = i18n.t("workspace.tabs.confirmations.bulk.threeItems", {
      first: clauses[0],
      second: clauses[1],
      third: clauses[2],
    });
  }
  return includesTerminals
    ? `${summary} ${i18n.t("workspace.tabs.confirmations.bulk.terminalWarning")}`
    : summary;
}

const BULK_CLOSE_LABELS: BulkCloseConfirmationLabels = {
  all: ({ agents, terminals, tabs }) =>
    formatBulkCloseMessage(
      [
        i18n.t("workspace.tabs.confirmations.bulk.archiveAgents", { count: agents }),
        i18n.t("workspace.tabs.confirmations.bulk.closeTerminals", { count: terminals }),
        i18n.t("workspace.tabs.confirmations.bulk.closeTabs", { count: tabs }),
      ],
      true,
    ),
  agentsAndTerminals: ({ agents, terminals }) =>
    formatBulkCloseMessage(
      [
        i18n.t("workspace.tabs.confirmations.bulk.archiveAgents", { count: agents }),
        i18n.t("workspace.tabs.confirmations.bulk.closeTerminals", { count: terminals }),
      ],
      true,
    ),
  terminalsAndTabs: ({ terminals, tabs }) =>
    formatBulkCloseMessage(
      [
        i18n.t("workspace.tabs.confirmations.bulk.closeTerminals", { count: terminals }),
        i18n.t("workspace.tabs.confirmations.bulk.closeTabs", { count: tabs }),
      ],
      true,
    ),
  agentsAndTabs: ({ agents, tabs }) =>
    formatBulkCloseMessage(
      [
        i18n.t("workspace.tabs.confirmations.bulk.archiveAgents", { count: agents }),
        i18n.t("workspace.tabs.confirmations.bulk.closeTabs", { count: tabs }),
      ],
      false,
    ),
  terminals: ({ terminals }) =>
    formatBulkCloseMessage(
      [i18n.t("workspace.tabs.confirmations.bulk.closeTerminals", { count: terminals })],
      true,
    ),
  tabs: ({ tabs }) =>
    formatBulkCloseMessage(
      [i18n.t("workspace.tabs.confirmations.bulk.closeTabs", { count: tabs })],
      false,
    ),
  agents: ({ agents }) =>
    formatBulkCloseMessage(
      [i18n.t("workspace.tabs.confirmations.bulk.archiveAgents", { count: agents })],
      false,
    ),
};

function getAgent(serverId: string, agentId: string): Agent | null {
  const session = useSessionStore.getState().sessions[serverId];
  return session?.agents?.get(agentId) ?? session?.agentDetails?.get(agentId) ?? null;
}

function getAgentClosePolicy(serverId: string, agentId: string) {
  const agent = getAgent(serverId, agentId);
  const parentAgent = agent?.parentAgentId
    ? (getAgent(serverId, agent.parentAgentId) ?? undefined)
    : undefined;
  return {
    agent,
    policy: resolveCloseAgentTabPolicy(agent, parentAgent),
  };
}

function isMissingAgentRecordError(error: unknown, message: string): boolean {
  if (error instanceof Error && error.name === "AgentNotFoundError") {
    return true;
  }
  return /^agent not found(?:$|\s|:)/i.test(message.trim());
}

function captureTabSnapshot(
  workspaceKey: string,
  tabId: string,
): { paneId: string; index: number; afterTabId?: string; tabState?: JsonValue } {
  const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
  if (!layout) return { paneId: "", index: 0 };
  const tab = collectAllTabs(layout.root).find((candidate) => candidate.tabId === tabId);
  const pane = findPaneContainingTab(layout.root, tabId);
  if (!pane) {
    return {
      paneId: "",
      index: 0,
      ...(tab?.state !== undefined ? { tabState: tab.state } : {}),
    };
  }
  const index = pane.tabIds.indexOf(tabId);
  if (index < 0) {
    return {
      paneId: pane.id,
      index: 0,
      ...(tab?.state !== undefined ? { tabState: tab.state } : {}),
    };
  }
  const afterTabId = index > 0 ? pane.tabIds[index - 1] : undefined;
  return {
    paneId: pane.id,
    index,
    ...(afterTabId ? { afterTabId } : {}),
    ...(tab?.state !== undefined ? { tabState: tab.state } : {}),
  };
}

function getLayoutTabs(workspaceKey: string): WorkspaceTabDescriptor[] {
  const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
  if (!layout) {
    return [];
  }
  return collectAllTabs(layout.root).map((tab) => {
    const descriptor: WorkspaceTabDescriptor = {
      key: tab.tabId,
      tabId: tab.tabId,
      kind: tab.target.kind,
      target: tab.target,
    };
    if (tab.state !== undefined) {
      descriptor.state = tab.state;
    }
    return descriptor;
  });
}

function pickTabs(workspaceKey: string, tabIds: readonly string[]): WorkspaceTabDescriptor[] {
  const tabsById = new Map(getLayoutTabs(workspaceKey).map((tab) => [tab.tabId, tab]));
  return tabIds.flatMap((tabId) => {
    const tab = tabsById.get(tabId);
    return tab ? [tab] : [];
  });
}

function isDraftModified(serverId: string, target: WorkspaceTabTarget | undefined): boolean {
  if (target?.kind !== "draft") return false;
  const draftKey = buildDraftStoreKey({ serverId, agentId: "", draftId: target.draftId });
  useDraftStore.getState().flushDraftText(draftKey);
  return hasUnsavedDraft(useDraftStore.getState(), draftKey);
}

/** Removes tabs atomically from layout and releases client-side draft/browser resources. */
function removeTabsBatch(
  workspaceKey: string,
  serverId: string,
  targets: ReadonlyArray<{ tabId: string; target: WorkspaceTabTarget }>,
): Set<string> {
  const existingById = new Map(getLayoutTabs(workspaceKey).map((tab) => [tab.tabId, tab.target]));
  const sheets = useWorkspaceLayoutStore.getState().sheetsByWorkspace[workspaceKey] ?? [];
  for (const sheet of sheets) {
    existingById.set(sheet.tab.tabId, sheet.tab.target);
  }

  const closedIds = new Set<string>();
  const layoutTargets: CloseWorkspaceTabTarget[] = [];
  const draftsToClear: string[] = [];

  for (const { tabId, target } of targets) {
    if (target.kind === "draft") {
      const current = existingById.get(tabId);
      // The draft can become an agent while the discard prompt is open.
      if (current?.kind !== "draft" || current.draftId !== target.draftId) continue;
      draftsToClear.push(target.draftId);
    }
    if (target.kind === "browser") {
      const { browserId } = target;
      useBrowserStore.getState().removeBrowser(browserId);
      removeResidentBrowserWebview(browserId);
      void getDesktopHost()?.browser?.unregisterWorkspaceBrowser?.(browserId);
    }
    closedIds.add(tabId);
    layoutTargets.push({
      tabId,
      unpinAgent: target.kind === "agent",
      hideAgent: false,
    });
  }

  if (layoutTargets.length > 0) {
    useWorkspaceLayoutStore.getState().closeTabs(workspaceKey, layoutTargets);
  }

  if (draftsToClear.length > 0) {
    const drafts = useDraftStore.getState();
    for (const draftId of draftsToClear) {
      const draftKey = buildDraftStoreKey({ serverId, agentId: "", draftId });
      drafts.clearDraftInput({ draftKey, lifecycle: "abandoned" });
      drafts.clearDraftMetadata({ draftKey });
    }
  }

  return closedIds;
}

function removeTab(
  workspaceKey: string,
  serverId: string,
  tabId: string,
  target: WorkspaceTabTarget,
): boolean {
  return removeTabsBatch(workspaceKey, serverId, [{ tabId, target }]).has(tabId);
}

export function createWorkspaceTabClose(ports: WorkspaceTabClosePorts) {
  const closing = createStore<ClosingWorkspaceTabs>(() => ({}));
  const closedTabs = createClosedWorkspaceTabsStore();
  let nextEntryId = 0;

  let activeToast: {
    workspaceKey: string;
    batchId: string;
    dismiss: DismissToast;
  } | null = null;

  function dismissActiveBatchToast(workspaceKey: string, batchId?: string): void {
    if (!activeToast || activeToast.workspaceKey !== workspaceKey) return;
    if (batchId !== undefined && activeToast.batchId !== batchId) return;
    const { dismiss } = activeToast;
    activeToast = null;
    dismiss();
  }

  function presentArchivedToast(workspaceKey: string, batchId: string, count: number): void {
    if (count <= 0 || !ports.showAgentArchivedToast) return;
    let dismiss: DismissToast = () => {};
    const entry = {
      workspaceKey,
      batchId,
      dismiss: () => dismiss(),
    };
    activeToast = entry;
    dismiss = ports.showAgentArchivedToast({
      count,
      onUndo: () => {
        if (activeToast === entry) activeToast = null;
        dismiss();
        restoreClosedBatch(workspaceKey, batchId);
      },
      onDismiss: () => {
        if (activeToast === entry) activeToast = null;
        closedTabs.discardBatch(workspaceKey, batchId);
      },
    });
  }

  function isTargetOpenInWorkspace(workspaceKey: string, target: WorkspaceTabTarget): boolean {
    const state = useWorkspaceLayoutStore.getState();
    const resourceKey = panelResourceKey(target);
    const layout = state.layoutByWorkspace[workspaceKey];
    if (
      layout &&
      collectAllTabs(layout.root).some((tab) => panelResourceKey(tab.target) === resourceKey)
    ) {
      return true;
    }
    const sheets = state.sheetsByWorkspace[workspaceKey] ?? [];
    return sheets.some((sheet) => panelResourceKey(sheet.tab.target) === resourceKey);
  }

  function isEntryStaleBeforeOpen(
    workspaceKey: string,
    serverId: string,
    entry: ClosedWorkspaceTabEntry,
  ): boolean {
    const isOpen = isTargetOpenInWorkspace(workspaceKey, entry.target);
    if (entry.target.kind === "agent" && entry.closeKind === "archive") {
      const { agentId } = entry.target;
      if (!ports.isAgentArchiving(serverId, agentId)) {
        const liveAgent =
          useSessionStore.getState().sessions[serverId]?.agents?.get(agentId) ?? null;
        if (liveAgent && !liveAgent.archivedAt) {
          return true;
        }
      }
      const knownAgent = getAgent(serverId, agentId);
      if (isOpen && (!knownAgent || !knownAgent.archivedAt)) {
        return true;
      }
      return false;
    }
    return isOpen;
  }

  function resolveReopenPlacement(workspaceKey: string, entry: ClosedWorkspaceTabEntry) {
    const state = useWorkspaceLayoutStore.getState();
    const layout = state.layoutByWorkspace[workspaceKey];
    const explorerSidebarPaneId = selectExplorerSidebarPaneId(state, workspaceKey);
    const originalPane = layout && entry.paneId ? findPaneById(layout.root, entry.paneId) : null;
    const targetHost = originalPane?.id === explorerSidebarPaneId ? "explorer" : "main";
    const canUseOriginalPane = Boolean(
      originalPane && panelSupportsHost(entry.target.kind, targetHost),
    );
    return {
      canUseOriginalPane,
      isExplorerPane: Boolean(canUseOriginalPane && originalPane?.id === explorerSidebarPaneId),
      placement: canUseOriginalPane
        ? { mode: "pane" as const, paneId: entry.paneId }
        : FOCUSED_PANE_PLACEMENT,
      insertionPosition: canUseOriginalPane
        ? {
            ...(entry.afterTabId ? { afterTabId: entry.afterTabId } : {}),
            atIndex: entry.index,
          }
        : undefined,
    };
  }

  function restoreEntry(
    workspaceKey: string,
    serverId: string,
    entry: ClosedWorkspaceTabEntry,
    options: { retryNextOnNotFound: boolean },
  ): void {
    const { isExplorerPane, placement, insertionPosition } = resolveReopenPlacement(
      workspaceKey,
      entry,
    );
    const store = useWorkspaceLayoutStore.getState();

    if (entry.target.kind === "agent" && entry.closeKind === "archive") {
      const { agentId } = entry.target;
      let openedTabId: string | null = null;

      // Project the active overlay synchronously before opening the tab so no "Archived" callout flashes.
      ports.setAgentArchiveDesired(serverId, agentId, "active", {
        immediate: true,
        optimisticProjection: true,
        agentSnapshot: entry.agentSnapshot,
        onHistoryDiverged: () => {
          ports.reportWarning?.(i18n.t("workspace.tabs.toasts.reloadedAgentHistoryDiverged"));
        },
        onError: (error) => {
          const message = toErrorMessage(error);
          if (isMissingAgentRecordError(error, message)) {
            if (openedTabId) {
              removeTab(workspaceKey, serverId, openedTabId, entry.target);
            }
            useSessionStore.getState().setAgentDetails(serverId, (previous) => {
              if (!previous.has(agentId)) return previous;
              const next = new Map(previous);
              next.delete(agentId);
              return next;
            });
            if (options.retryNextOnNotFound) {
              reopenClosedTab(workspaceKey);
            }
            return;
          }
          ports.reportError(message);
        },
      });

      openedTabId = store.openTab({
        workspaceKey,
        target: entry.target,
        intent: "reveal",
        pin: true,
        placement,
        insertionPosition,
        ...(entry.tabState !== undefined ? { state: entry.tabState } : {}),
      });
      if (openedTabId && entry.tabState !== undefined) {
        store.setTabState(workspaceKey, openedTabId, entry.tabState);
      }
      if (isExplorerPane && store.layoutMode !== "compact") {
        store.showExplorerSidebar(workspaceKey);
      }
      return;
    }

    const openedTabId = store.openTab({
      workspaceKey,
      target: entry.target,
      intent: "reveal",
      placement,
      insertionPosition,
      ...(entry.tabState !== undefined ? { state: entry.tabState } : {}),
    });
    if (openedTabId && entry.tabState !== undefined) {
      store.setTabState(workspaceKey, openedTabId, entry.tabState);
    }
    if (isExplorerPane && store.layoutMode !== "compact") {
      store.showExplorerSidebar(workspaceKey);
    }
  }

  function restoreClosedBatch(workspaceKey: string, batchId: string): boolean {
    const identity = parseWorkspaceTabPersistenceKey(workspaceKey);
    if (!identity) return false;
    const entries = closedTabs.takeBatch(workspaceKey, batchId);
    if (entries.length === 0) return false;

    let restoredAny = false;
    for (const entry of entries) {
      if (isEntryStaleBeforeOpen(workspaceKey, identity.serverId, entry)) continue;
      restoredAny = true;
      restoreEntry(workspaceKey, identity.serverId, entry, {
        retryNextOnNotFound: false,
      });
    }
    return restoredAny;
  }

  function reopenClosedTab(workspaceKey: string): boolean {
    const identity = parseWorkspaceTabPersistenceKey(workspaceKey);
    if (!identity) return false;

    while (true) {
      const entry = closedTabs.pop(workspaceKey);
      if (!entry) return false;
      if (entry.batchId) {
        dismissActiveBatchToast(workspaceKey, entry.batchId);
      }
      if (isEntryStaleBeforeOpen(workspaceKey, identity.serverId, entry)) {
        continue;
      }
      restoreEntry(workspaceKey, identity.serverId, entry, {
        retryNextOnNotFound: true,
      });
      return true;
    }
  }

  function setClosing(workspaceKey: string, tabId: string, isClosing: boolean): void {
    closing.setState((state) => {
      const tabIds = new Set(state[workspaceKey]);
      if (isClosing) tabIds.add(tabId);
      else tabIds.delete(tabId);
      return { [workspaceKey]: tabIds };
    });
  }

  /** Runs one close per tab at a time; a repeat while it is pending does nothing. */
  async function whileClosing(
    workspaceKey: string,
    tabId: string,
    close: () => Promise<boolean>,
  ): Promise<boolean> {
    if (closing.getState()[workspaceKey]?.has(tabId)) {
      return false;
    }
    setClosing(workspaceKey, tabId, true);
    try {
      return await close();
    } finally {
      setClosing(workspaceKey, tabId, false);
    }
  }

  async function confirmDiscardChanges(
    workspaceKey: string,
    tabId: string,
    draftModified = false,
  ): Promise<boolean> {
    const attributes = getWorkspacePanelAttributes(workspaceKey, tabId);
    if (!attributes.modified && !draftModified) return true;
    const resumePendingSave = attributes.suspendPendingSave?.();
    const confirmed = await ports.confirm({
      title: i18n.t("workspace.tabs.confirmations.unsavedTitle"),
      message: i18n.t("workspace.tabs.confirmations.unsavedMessage"),
      confirmLabel: i18n.t("workspace.tabs.confirmations.closeWithoutSaving"),
      cancelLabel: i18n.t("workspace.tabs.confirmations.cancel"),
      destructive: true,
    });
    if (!confirmed) resumePendingSave?.();
    return confirmed;
  }

  async function killHostTerminal(serverId: string, terminalId: string): Promise<void> {
    const client = ports.getClient(serverId);
    if (!client) {
      throw new Error(i18n.t("workspace.terminal.hostDisconnected"));
    }
    await killTerminal(client, terminalId);
  }

  async function closeTerminalTab(input: {
    workspaceKey: string;
    serverId: string;
    tabId: string;
    terminalId: string;
  }): Promise<boolean> {
    const { workspaceKey, serverId, tabId, terminalId } = input;
    if (ports.pendingTerminals?.has(workspaceKey, terminalId)) {
      removeTab(workspaceKey, serverId, tabId, { kind: "terminal", terminalId });
      ports.pendingTerminals.cancel(workspaceKey, terminalId);
      return true;
    }
    const confirmed = await ports.confirm({
      title: i18n.t("workspace.tabs.confirmations.closeTerminalTitle"),
      message: i18n.t("workspace.tabs.confirmations.closeTerminalMessage"),
      confirmLabel: i18n.t("workspace.tabs.confirmations.close"),
      cancelLabel: i18n.t("workspace.tabs.confirmations.cancel"),
      destructive: true,
    });
    if (!confirmed) {
      return false;
    }

    const queryKey = buildHostTerminalsQueryKey(serverId);
    // Only lists holding the terminal are written: a write also bumps a list's update time.
    ports.queryClient.setQueriesData<ListTerminalsPayload>(
      {
        queryKey,
        predicate: (query) =>
          (query.state.data as ListTerminalsPayload | undefined)?.terminals.some(
            (terminal) => terminal.id === terminalId,
          ) ?? false,
      },
      removeTerminalFromPayload(terminalId),
    );
    removeTab(workspaceKey, serverId, tabId, { kind: "terminal", terminalId });

    void killHostTerminal(serverId, terminalId).catch(
      () => void ports.queryClient.invalidateQueries({ queryKey }),
    );
    return true;
  }

  async function closeAgentTab(input: {
    workspaceKey: string;
    serverId: string;
    tabId: string;
    agentId: string;
  }): Promise<boolean> {
    const { workspaceKey, serverId, tabId, agentId } = input;
    const { agent, policy: closePolicy } = getAgentClosePolicy(serverId, agentId);

    if (agent?.status === "running" && closePolicy.kind === "archive-on-close") {
      const confirmed = await ports.confirm({
        title: i18n.t("workspace.tabs.confirmations.archiveRunningAgentTitle"),
        message: i18n.t("workspace.tabs.confirmations.archiveRunningAgentMessage"),
        confirmLabel: i18n.t("workspace.tabs.confirmations.archive"),
        cancelLabel: i18n.t("workspace.tabs.confirmations.cancel"),
        destructive: true,
      });
      if (!confirmed) {
        return false;
      }
    }

    const { tabState, ...position } = captureTabSnapshot(workspaceKey, tabId);
    const agentSnapshot = getAgent(serverId, agentId) ?? undefined;
    removeTab(workspaceKey, serverId, tabId, { kind: "agent", agentId });

    const entryId = `closed-${++nextEntryId}`;
    if (closePolicy.kind === "archive-on-close") {
      const batchId = `batch-${entryId}`;
      closedTabs.push(workspaceKey, [
        {
          id: entryId,
          target: { kind: "agent", agentId },
          ...position,
          ...(tabState !== undefined ? { tabState } : {}),
          closeKind: "archive",
          agentSnapshot,
          batchId,
        },
      ]);
      ports.setAgentArchiveDesired(serverId, agentId, "archived", {
        confirmedRunning: agent?.status === "running",
        agentSnapshot,
        onError: (error) => {
          closedTabs.removeEntry(workspaceKey, entryId);
          dismissActiveBatchToast(workspaceKey, batchId);
          ports.reportError(toErrorMessage(error));
        },
      });
      presentArchivedToast(workspaceKey, batchId, 1);
      return true;
    }

    closedTabs.push(workspaceKey, [
      {
        id: entryId,
        target: { kind: "agent", agentId },
        ...position,
        ...(tabState !== undefined ? { tabState } : {}),
        closeKind: agent?.archivedAt != null ? "tab" : "layout-only",
      },
    ]);
    return true;
  }

  /** Closes one tab after its guards, then releases what it owns. Resolves true once removed. */
  async function closeTab(workspaceKey: string, tabId: string): Promise<boolean> {
    return whileClosing(workspaceKey, tabId, () => closeTabNow(workspaceKey, tabId));
  }

  async function closeTabNow(workspaceKey: string, tabId: string): Promise<boolean> {
    const identity = parseWorkspaceTabPersistenceKey(workspaceKey);
    if (!identity) {
      return false;
    }
    const { serverId } = identity;
    const sheets = useWorkspaceLayoutStore.getState().sheetsByWorkspace[workspaceKey];
    // A sheet is a view over its resource, so dismissing it releases nothing.
    if (sheets?.some((sheet) => sheet.tab.tabId === tabId)) {
      if (!(await confirmDiscardChanges(workspaceKey, tabId))) {
        return false;
      }
      useWorkspaceLayoutStore.getState().closeTab(workspaceKey, tabId);
      return true;
    }

    const tab = getLayoutTabs(workspaceKey).find((candidate) => candidate.tabId === tabId);
    if (
      !tab ||
      !(await confirmDiscardChanges(workspaceKey, tabId, isDraftModified(serverId, tab.target)))
    ) {
      return false;
    }
    const { target } = tab;
    if (target.kind === "terminal") {
      const { terminalId } = target;
      return closeTerminalTab({ workspaceKey, serverId, tabId, terminalId });
    }
    if (target.kind === "agent") {
      const { agentId } = target;
      return closeAgentTab({ workspaceKey, serverId, tabId, agentId });
    }
    const { tabState, ...position } = captureTabSnapshot(workspaceKey, tabId);
    const removed = removeTab(workspaceKey, serverId, tabId, target);
    if (removed && isRecoverableClosedTabTarget(target)) {
      closedTabs.push(workspaceKey, [
        {
          id: `closed-${++nextEntryId}`,
          target,
          ...position,
          ...(tabState !== undefined ? { tabState } : {}),
          closeKind: "tab",
        },
      ]);
    }
    return removed;
  }

  /** One prompt for the whole set. Resolves false when the user declines it. */
  async function closeTogether(
    workspaceKey: string,
    tabIds: readonly string[],
    prompt: keyof typeof BULK_CLOSE_PROMPTS,
  ): Promise<boolean> {
    const identity = parseWorkspaceTabPersistenceKey(workspaceKey);
    if (!identity) {
      return false;
    }
    const { serverId } = identity;
    const classifyTabs = (tabs: WorkspaceTabDescriptor[]) =>
      classifyBulkClosableTabs(
        tabs,
        (agentId) =>
          getAgentClosePolicy(serverId, agentId).policy.kind === "layout-only"
            ? "layout-only"
            : "archive",
        (terminalId) => ports.pendingTerminals?.has(workspaceKey, terminalId) ?? false,
      );
    const tabsToConfirm = pickTabs(workspaceKey, tabIds);
    if (tabsToConfirm.length === 0) {
      return true;
    }
    const { titleKey, logLabel } = BULK_CLOSE_PROMPTS[prompt];

    const promptGroups = classifyTabs(tabsToConfirm);
    const modifiedCount = tabsToConfirm.filter(
      (tab) =>
        isDraftModified(serverId, tab.target) ||
        getWorkspacePanelAttributes(workspaceKey, tab.tabId).modified,
    ).length;
    const message = buildBulkCloseConfirmationMessage(promptGroups, BULK_CLOSE_LABELS);
    const confirmed = await ports.confirm({
      title: i18n.t(titleKey),
      message:
        modifiedCount > 0
          ? `${message}\n\n${i18n.t("workspace.tabs.confirmations.bulkUnsaved", { count: modifiedCount })}`
          : message,
      confirmLabel: i18n.t("workspace.tabs.confirmations.close"),
      cancelLabel: i18n.t("workspace.tabs.confirmations.cancel"),
      destructive: true,
    });
    if (!confirmed) {
      return false;
    }

    // Re-check tabs and pending-vs-live state after confirmation: a starting terminal may have
    // attached while the dialog was open, so it must be killed rather than cancelled.
    const tabsToClose = pickTabs(workspaceKey, tabIds);
    if (tabsToClose.length === 0) {
      return true;
    }
    const groups = classifyTabs(tabsToClose);

    const batchId = `batch-${++nextEntryId}`;
    const archivedAgentIds = new Set(groups.archiveAgentTabs.map((item) => item.agentId));
    const tabSnapshots = tabsToClose.map((tab) => {
      const { tabState, ...position } = captureTabSnapshot(workspaceKey, tab.tabId);
      return {
        tab,
        position,
        tabState,
        agentSnapshot:
          tab.target.kind === "agent"
            ? (getAgent(serverId, tab.target.agentId) ?? undefined)
            : undefined,
      };
    });

    if (groups.terminalTabs.length > 0) {
      const terminalIds = new Set(groups.terminalTabs.map((item) => item.terminalId));
      const terminalsQueryKey = buildHostTerminalsQueryKey(serverId);
      ports.queryClient.setQueriesData<ListTerminalsPayload>(
        {
          queryKey: terminalsQueryKey,
          predicate: (query) =>
            (query.state.data as ListTerminalsPayload | undefined)?.terminals.some((t) =>
              terminalIds.has(t.id),
            ) ?? false,
        },
        (payload) => {
          let next = payload;
          for (const terminalId of terminalIds) {
            next = removeTerminalFromPayload(terminalId)(next);
          }
          return next;
        },
      );
    }

    const entryIdByAgentId = new Map<string, string>();
    const closedEntries: ClosedWorkspaceTabEntry[] = [];
    for (const snapshot of tabSnapshots) {
      const { tab, position, tabState, agentSnapshot } = snapshot;
      if (!isRecoverableClosedTabTarget(tab.target)) continue;
      if (tab.target.kind === "agent") {
        const isArchived = archivedAgentIds.has(tab.target.agentId);
        const entryId = `closed-${++nextEntryId}`;
        if (isArchived) {
          entryIdByAgentId.set(tab.target.agentId, entryId);
        }
        let closeKind: "archive" | "tab" | "layout-only";
        if (isArchived) {
          closeKind = "archive";
        } else if (agentSnapshot?.archivedAt != null) {
          closeKind = "tab";
        } else {
          closeKind = "layout-only";
        }
        closedEntries.push({
          id: entryId,
          target: tab.target,
          ...position,
          ...(tabState !== undefined ? { tabState } : {}),
          closeKind,
          ...(agentSnapshot ? { agentSnapshot } : {}),
          ...(archivedAgentIds.size > 0 ? { batchId } : {}),
        });
      } else {
        closedEntries.push({
          id: `closed-${++nextEntryId}`,
          target: tab.target,
          ...position,
          ...(tabState !== undefined ? { tabState } : {}),
          closeKind: "tab",
          ...(archivedAgentIds.size > 0 ? { batchId } : {}),
        });
      }
    }

    closedTabs.push(workspaceKey, closedEntries);

    let failedBatchAgents = 0;
    const totalBatchAgents = archivedAgentIds.size;

    closeBulkWorkspaceTabs({
      client: ports.getClient(serverId),
      groups,
      closeLayoutTabs: (targets) => {
        removeTabsBatch(workspaceKey, serverId, targets);
      },
      cancelPendingTerminals: (terminalIds) => {
        for (const terminalId of terminalIds) {
          ports.pendingTerminals?.cancel(workspaceKey, terminalId);
        }
      },
      archiveAgentBatch: (agentIds) => {
        const snapshotByAgentId = new Map<string, Agent>();
        for (const snapshot of tabSnapshots) {
          if (snapshot.tab.target.kind === "agent" && snapshot.agentSnapshot) {
            snapshotByAgentId.set(snapshot.tab.target.agentId, snapshot.agentSnapshot);
          }
        }
        ports.setAgentArchiveDesiredBatch(
          agentIds.map((agentId) => ({
            serverId,
            agentId,
            desired: "archived",
            agentSnapshot: snapshotByAgentId.get(agentId),
            onError: (error) => {
              console.warn(`[workspaceTabClose] Failed to bulk close tabs ${logLabel}`, {
                error,
                agentId,
              });
              const entryId = entryIdByAgentId.get(agentId);
              if (entryId) {
                closedTabs.removeEntry(workspaceKey, entryId);
              }
              failedBatchAgents += 1;
              if (failedBatchAgents >= totalBatchAgents) {
                dismissActiveBatchToast(workspaceKey, batchId);
              }
            },
          })),
          { immediate: true },
        );
      },
      logLabel,
      warn: (warning, payload) => {
        console.warn(warning, payload);
      },
    });

    if (totalBatchAgents > 0) {
      presentArchivedToast(workspaceKey, batchId, totalBatchAgents);
    }
    return true;
  }

  function closeTabs(
    workspaceKey: string,
    tabIds: readonly string[],
    scope: BulkCloseScope,
  ): Promise<boolean> {
    return closeTogether(workspaceKey, tabIds, scope);
  }

  /** Closes a pane and its tabs behind one prompt. Resolves true once the pane is gone. */
  async function closePane(workspaceKey: string, paneId: string): Promise<boolean> {
    const state = useWorkspaceLayoutStore.getState();
    const layout = state.layoutByWorkspace[workspaceKey];
    if (!layout) {
      return false;
    }
    const pane = findPaneById(layout.root, paneId);
    // Ask before tearing anything down. The layout refuses to dismiss the final
    // visible pane, and discovering that after closing its tabs would cost the
    // user the tabs and leave the pane standing.
    const explorerSidebarPaneId = selectExplorerSidebarPaneId(state, workspaceKey);
    if (!pane || !canDismissPaneInLayout(layout, paneId, explorerSidebarPaneId)) {
      return false;
    }
    if (!(await closeTogether(workspaceKey, pane.tabIds, "pane"))) {
      return false;
    }
    useWorkspaceLayoutStore.getState().closePane(workspaceKey, paneId);
    return true;
  }

  return {
    closing,
    closedTabs: closedTabs.store,
    closeTab,
    closeTabs,
    closePane,
    reopenClosedTab,
    restoreClosedBatch,
  };
}
