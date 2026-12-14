import { discardAgentLaunchForClosedDraft } from "@/plugins/agent-launch/journal";
import type { QueryClient } from "@tanstack/react-query";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { getOpenAgentTabLabel } from "@getpaseo/protocol/agent-labels";
import { createStore } from "zustand/vanilla";
import type { DismissToast } from "@/components/toast-host";
import { getDesktopHost } from "@/desktop/host";
import { removeResidentBrowserWebview } from "@/desktop/browser/resident-webviews";
import { useBrowserStore } from "@/desktop/browser/store";
import { applyOptimisticBulkArchive, archiveAgent } from "@/hooks/use-archive-agent";
import { runAgentUnarchive } from "@/hooks/use-unarchive-agent";
import { beginAgentUnarchive, finishAgentUnarchive } from "@/stores/unarchive-agent-store";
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
import {
  canDismissPaneInLayout,
  collectAllTabs,
  findPaneById,
  findPaneContainingTab,
  FOCUSED_PANE_PLACEMENT,
  selectExplorerSidebarPaneId,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { resolveCloseAgentTabPolicy } from "@/subagents/policies";
import { getOrCreateClientId } from "@/utils/client-id";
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
  getClient: (
    serverId: string,
  ) => Pick<DaemonClient, "killTerminal" | "updateAgent" | "closeItems" | "refreshAgent"> | null;
  isConnected?: (serverId: string) => boolean;
  showAgentArchivedToast?: (input: {
    count: number;
    onUndo: () => void;
    onDismiss: () => void;
  }) => DismissToast;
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

const BULK_CLOSE_LABELS: BulkCloseConfirmationLabels = {
  all: (counts) => i18n.t("workspace.tabs.confirmations.bulk.all", counts),
  agentsAndTerminals: (counts) =>
    i18n.t("workspace.tabs.confirmations.bulk.agentsAndTerminals", counts),
  terminalsAndTabs: (counts) =>
    i18n.t("workspace.tabs.confirmations.bulk.terminalsAndTabs", counts),
  agentsAndTabs: (counts) => i18n.t("workspace.tabs.confirmations.bulk.agentsAndTabs", counts),
  terminals: (counts) => i18n.t("workspace.tabs.confirmations.bulk.terminals", counts),
  tabs: (counts) => i18n.t("workspace.tabs.confirmations.bulk.tabs", counts),
  agents: (counts) => i18n.t("workspace.tabs.confirmations.bulk.agents", counts),
};

function getAgent(serverId: string, agentId: string): Agent | null {
  const session = useSessionStore.getState().sessions[serverId];
  return session?.agents?.get(agentId) ?? session?.agentDetails?.get(agentId) ?? null;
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

/** Removes the tab and everything this client holds for it. Daemon resources are the caller's. */
function removeTab(
  workspaceKey: string,
  serverId: string,
  tabId: string,
  target: WorkspaceTabTarget,
): boolean {
  if (target.kind === "draft") {
    const current = getLayoutTabs(workspaceKey).find((tab) => tab.tabId === tabId)?.target;
    // The draft can become an agent while the discard prompt is open.
    if (current?.kind !== "draft" || current.draftId !== target.draftId) return false;
  }
  const layout = useWorkspaceLayoutStore.getState();
  if (target.kind === "agent") {
    layout.unpinAgent(workspaceKey, target.agentId);
    layout.hideAgent(workspaceKey, target.agentId);
  }
  if (target.kind === "browser") {
    const { browserId } = target;
    useBrowserStore.getState().removeBrowser(browserId);
    removeResidentBrowserWebview(browserId);
    void getDesktopHost()?.browser?.unregisterWorkspaceBrowser?.(browserId);
  }
  layout.closeTab(workspaceKey, tabId);
  if (target.kind === "draft") {
    const draftKey = buildDraftStoreKey({ serverId, agentId: "", draftId: target.draftId });
    const drafts = useDraftStore.getState();
    void discardAgentLaunchForClosedDraft(target.draftId).catch(() => undefined);
    drafts.clearDraftInput({ draftKey, lifecycle: "abandoned" });
    drafts.clearDraftMetadata({ draftKey });
  }
  return true;
}

export function createWorkspaceTabClose(ports: WorkspaceTabClosePorts) {
  const closing = createStore<ClosingWorkspaceTabs>(() => ({}));
  const closedTabs = createClosedWorkspaceTabsStore();
  const settledArchivePromises = new WeakSet<Promise<void>>();
  const failedArchivePromises = new WeakSet<Promise<void>>();
  // Tracks the latest close or reopen epoch per agent so an older Undo awaiting an
  // in-flight archive cannot unarchive the agent after a newer close already superseded it.
  const latestAgentRecoveryEpoch = new Map<string, number>();
  let nextEntryId = 0;

  function bumpAgentRecoveryEpoch(serverId: string, agentId: string): number {
    const key = `${serverId}:${agentId}`;
    const next = (latestAgentRecoveryEpoch.get(key) ?? 0) + 1;
    latestAgentRecoveryEpoch.set(key, next);
    return next;
  }

  function isAgentRecoveryEpochCurrent(serverId: string, agentId: string, epoch: number): boolean {
    return latestAgentRecoveryEpoch.get(`${serverId}:${agentId}`) === epoch;
  }

  function trackArchivePromise(
    promise: Promise<void>,
    onError?: () => void,
    onSettled?: () => void,
  ): Promise<void> {
    const tracked = promise
      .catch(() => {
        failedArchivePromises.add(tracked);
        onError?.();
      })
      .finally(() => {
        settledArchivePromises.add(tracked);
        onSettled?.();
      });
    return tracked;
  }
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
        void restoreClosedBatch(workspaceKey, batchId);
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
    if (entry.target.kind === "agent") {
      const { agentId } = entry.target;
      const isOpen = isTargetOpenInWorkspace(workspaceKey, entry.target);
      if (entry.closeKind === "archive") {
        // While the archive RPC is still in flight (notably bulk closeItems, which doesn't
        // optimistically stamp archivedAt), an active entry in session.agents is pre-reply.
        if (!entry.archivePromise || settledArchivePromises.has(entry.archivePromise)) {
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
    return isTargetOpenInWorkspace(workspaceKey, entry.target);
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

  function seedArchivedSnapshotIfMissing(
    serverId: string,
    agentId: string,
    snapshot: Agent | undefined,
  ): void {
    if (!snapshot) return;
    const session = useSessionStore.getState().sessions[serverId];
    if (session?.agents?.get(agentId) || session?.agentDetails?.get(agentId)) return;
    const archivedSnapshot: Agent = {
      ...snapshot,
      archivedAt: snapshot.archivedAt ?? new Date(),
    };
    useSessionStore.getState().setAgentDetails(serverId, (previous) => {
      const next = new Map(previous);
      next.set(agentId, archivedSnapshot);
      return next;
    });
  }

  async function waitForPendingArchiveAndCheckNeedsUnarchive(
    serverId: string,
    agentId: string,
    entry: ClosedWorkspaceTabEntry,
  ): Promise<boolean> {
    if (entry.archivePromise) {
      const token = beginAgentUnarchive({ serverId, agentId });
      try {
        await entry.archivePromise.catch(() => {});
      } finally {
        finishAgentUnarchive({ serverId, agentId }, token);
      }
      if (failedArchivePromises.has(entry.archivePromise)) {
        return false;
      }
    }
    const latest = useSessionStore.getState().sessions[serverId]?.agents?.get(agentId) ?? null;
    if (
      latest &&
      !latest.archivedAt &&
      (!entry.archivePromise || settledArchivePromises.has(entry.archivePromise))
    ) {
      // Only skip refresh if we aren't racing bulk closeItems (which removes from agents slightly later).
      const details = useSessionStore.getState().sessions[serverId]?.agentDetails?.get(agentId);
      if (!details?.archivedAt && !entry.agentSnapshot) {
        return false;
      }
    }
    return true;
  }

  async function unarchiveReopenedAgent(input: {
    workspaceKey: string;
    serverId: string;
    agentId: string;
    openedTabId: string | null;
    entry: ClosedWorkspaceTabEntry;
    recoveryEpoch: number;
    retryNextOnNotFound: boolean;
  }): Promise<void> {
    const {
      workspaceKey,
      serverId,
      agentId,
      openedTabId,
      entry,
      recoveryEpoch,
      retryNextOnNotFound,
    } = input;
    const shouldUnarchive = await waitForPendingArchiveAndCheckNeedsUnarchive(
      serverId,
      agentId,
      entry,
    );
    if (!shouldUnarchive || !isAgentRecoveryEpochCurrent(serverId, agentId, recoveryEpoch)) {
      return;
    }
    const client = ports.getClient(serverId);
    const connected = ports.isConnected ? ports.isConnected(serverId) : Boolean(client);
    if (!client || !connected) {
      ports.reportError(i18n.t("workspace.terminal.hostDisconnected"));
      return;
    }
    try {
      await runAgentUnarchive({
        serverId,
        agentId,
        client,
        isConnected: connected,
        onRefreshed: (refreshed) => {
          if (refreshed.historyDiverged) {
            ports.reportWarning?.(i18n.t("workspace.tabs.toasts.reloadedAgentHistoryDiverged"));
          }
        },
      });
    } catch (error) {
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
        if (retryNextOnNotFound) {
          await reopenClosedTab(workspaceKey);
        }
        return;
      }
      ports.reportError(message);
    }
  }

  function restoreEntry(
    workspaceKey: string,
    serverId: string,
    entry: ClosedWorkspaceTabEntry,
    options: { retryNextOnNotFound: boolean },
  ): Promise<void> | null {
    const { isExplorerPane, placement, insertionPosition } = resolveReopenPlacement(
      workspaceKey,
      entry,
    );
    const store = useWorkspaceLayoutStore.getState();

    if (entry.target.kind === "agent" && entry.closeKind === "archive") {
      const { agentId } = entry.target;
      const recoveryEpoch = bumpAgentRecoveryEpoch(serverId, agentId);
      seedArchivedSnapshotIfMissing(serverId, agentId, entry.agentSnapshot);
      const openedTabId = store.openTab({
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
      return unarchiveReopenedAgent({
        workspaceKey,
        serverId,
        agentId,
        openedTabId,
        entry,
        recoveryEpoch,
        retryNextOnNotFound: options.retryNextOnNotFound,
      });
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
    return null;
  }

  async function restoreClosedBatch(workspaceKey: string, batchId: string): Promise<boolean> {
    const identity = parseWorkspaceTabPersistenceKey(workspaceKey);
    if (!identity) return false;
    const entries = closedTabs.takeBatch(workspaceKey, batchId);
    if (entries.length === 0) return false;

    const pendingUnarchives: Promise<void>[] = [];
    let restoredAny = false;
    for (const entry of entries) {
      if (isEntryStaleBeforeOpen(workspaceKey, identity.serverId, entry)) continue;
      restoredAny = true;
      const promise = restoreEntry(workspaceKey, identity.serverId, entry, {
        retryNextOnNotFound: false,
      });
      if (promise) pendingUnarchives.push(promise);
    }
    if (pendingUnarchives.length > 0) {
      await Promise.all(pendingUnarchives);
    }
    return restoredAny;
  }

  async function reopenClosedTab(workspaceKey: string): Promise<boolean> {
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
      const unarchive = restoreEntry(workspaceKey, identity.serverId, entry, {
        retryNextOnNotFound: true,
      });
      if (unarchive) {
        void unarchive;
      }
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

  async function killTerminal(serverId: string, terminalId: string): Promise<void> {
    const client = ports.getClient(serverId);
    if (!client) {
      throw new Error(i18n.t("workspace.terminal.hostDisconnected"));
    }
    const payload = await client.killTerminal(terminalId);
    if (!payload.success) {
      throw new Error("Unable to close terminal");
    }
  }

  async function closeTerminalTab(input: {
    workspaceKey: string;
    serverId: string;
    tabId: string;
    terminalId: string;
  }): Promise<boolean> {
    const { workspaceKey, serverId, tabId, terminalId } = input;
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

    void killTerminal(serverId, terminalId).catch(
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
    const agent = getAgent(serverId, agentId);
    let closePolicy = resolveCloseAgentTabPolicy(agent);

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

    if (closePolicy.kind === "layout-only") {
      const client = ports.getClient(serverId);
      if (!client) {
        ports.reportError(i18n.t("common.errors.daemonClientUnavailable"));
        return false;
      }
      try {
        const clientId = await getOrCreateClientId();
        await client.updateAgent(agentId, {
          labels: { [getOpenAgentTabLabel(clientId)]: "false" },
        });
        // The agent may have been detached while the label was being written.
        closePolicy = resolveCloseAgentTabPolicy(getAgent(serverId, agentId));
      } catch (error) {
        console.error("[workspaceTabClose] Failed to close subagent tab", { error, agentId });
        ports.reportError(i18n.t("workspace.tabs.toasts.failedToCloseAgent"));
        return false;
      }
    }

    const { tabState, ...position } = captureTabSnapshot(workspaceKey, tabId);
    const agentSnapshot = getAgent(serverId, agentId) ?? undefined;
    bumpAgentRecoveryEpoch(serverId, agentId);
    removeTab(workspaceKey, serverId, tabId, { kind: "agent", agentId });

    const entryId = `closed-${++nextEntryId}`;
    if (closePolicy.kind === "archive-on-close") {
      const batchId = `batch-${entryId}`;
      const archivePromise = trackArchivePromise(
        archiveAgent(ports.queryClient, { serverId, agentId }),
        () => {
          closedTabs.removeEntry(workspaceKey, entryId);
          dismissActiveBatchToast(workspaceKey, batchId);
        },
      );
      closedTabs.push(workspaceKey, [
        {
          id: entryId,
          target: { kind: "agent", agentId },
          ...position,
          ...(tabState !== undefined ? { tabState } : {}),
          closeKind: "archive",
          agentSnapshot,
          archivePromise,
          batchId,
        },
      ]);
      presentArchivedToast(workspaceKey, batchId, 1);
    } else {
      closedTabs.push(workspaceKey, [
        {
          id: entryId,
          target: { kind: "agent", agentId },
          ...position,
          ...(tabState !== undefined ? { tabState } : {}),
          closeKind: "layout-only",
        },
      ]);
    }
    return true;
  }

  /** Closes one tab after its guards, then releases what it owns. Resolves true once removed. */
  async function closeTab(workspaceKey: string, tabId: string): Promise<boolean> {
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
      return whileClosing(workspaceKey, tabId, () =>
        closeTerminalTab({ workspaceKey, serverId, tabId, terminalId }),
      );
    }
    if (target.kind === "agent") {
      const { agentId } = target;
      return whileClosing(workspaceKey, tabId, () =>
        closeAgentTab({ workspaceKey, serverId, tabId, agentId }),
      );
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

  function buildBulkClosedEntries(input: {
    batchId: string | undefined;
    tabSnapshots: ReadonlyArray<{
      tab: WorkspaceTabDescriptor;
      position: { paneId: string; index: number; afterTabId?: string };
      tabState: JsonValue | undefined;
      agentSnapshot: Agent | undefined;
    }>;
    closedTabIds: ReadonlySet<string>;
    archivedAgentIds: ReadonlySet<string>;
    archivedAgentPromises: ReadonlyMap<string, Promise<void>>;
    bulkArchivePromise: Promise<void> | undefined;
    bulkArchiveFailed: boolean;
    bulkFailedAgentIds: ReadonlySet<string>;
  }): {
    closedEntries: ClosedWorkspaceTabEntry[];
    archivedCount: number;
    bulkArchivedEntryIdByAgentId: Map<string, string>;
  } {
    const closedEntries: ClosedWorkspaceTabEntry[] = [];
    const bulkArchivedEntryIdByAgentId = new Map<string, string>();
    let archivedCount = 0;
    for (const snapshot of input.tabSnapshots) {
      const { tab, position, tabState, agentSnapshot } = snapshot;
      if (!input.closedTabIds.has(tab.tabId) || !isRecoverableClosedTabTarget(tab.target)) {
        continue;
      }
      if (tab.target.kind === "agent") {
        const isBulkArchived =
          input.archivedAgentIds.has(tab.target.agentId) &&
          !input.archivedAgentPromises.has(tab.target.agentId);
        if (
          isBulkArchived &&
          (input.bulkArchiveFailed || input.bulkFailedAgentIds.has(tab.target.agentId))
        ) {
          continue;
        }
        const isArchived = input.archivedAgentIds.has(tab.target.agentId);
        if (isArchived) archivedCount += 1;
        const entryId = `closed-${++nextEntryId}`;
        if (isBulkArchived) {
          bulkArchivedEntryIdByAgentId.set(tab.target.agentId, entryId);
        }
        closedEntries.push({
          id: entryId,
          target: tab.target,
          ...position,
          ...(tabState !== undefined ? { tabState } : {}),
          closeKind: isArchived ? "archive" : "layout-only",
          ...(agentSnapshot ? { agentSnapshot } : {}),
          ...(isArchived
            ? {
                archivePromise:
                  input.archivedAgentPromises.get(tab.target.agentId) ?? input.bulkArchivePromise,
              }
            : {}),
          ...(input.batchId ? { batchId: input.batchId } : {}),
        });
      } else {
        closedEntries.push({
          id: `closed-${++nextEntryId}`,
          target: tab.target,
          ...position,
          ...(tabState !== undefined ? { tabState } : {}),
          closeKind: "tab",
          ...(input.batchId ? { batchId: input.batchId } : {}),
        });
      }
    }
    return { closedEntries, archivedCount, bulkArchivedEntryIdByAgentId };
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
    const tabsToClose = pickTabs(workspaceKey, tabIds);
    if (tabsToClose.length === 0) {
      return true;
    }
    const { titleKey, logLabel } = BULK_CLOSE_PROMPTS[prompt];
    const client = ports.getClient(serverId);

    const groups = classifyBulkClosableTabs(tabsToClose, (agentId) =>
      resolveCloseAgentTabPolicy(getAgent(serverId, agentId)).kind === "layout-only"
        ? "layout-only"
        : "archive",
    );
    const modifiedCount = tabsToClose.filter(
      (tab) =>
        isDraftModified(serverId, tab.target) ||
        getWorkspacePanelAttributes(workspaceKey, tab.tabId).modified,
    ).length;
    const message = buildBulkCloseConfirmationMessage(groups, BULK_CLOSE_LABELS);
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

    const batchId = `batch-${++nextEntryId}`;
    const tabSnapshots = tabsToClose.map((tab) => {
      const { tabState, ...position } = captureTabSnapshot(workspaceKey, tab.tabId);
      if (tab.target.kind === "agent") {
        bumpAgentRecoveryEpoch(serverId, tab.target.agentId);
      }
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
    const closedTabIds = new Set<string>();
    const archivedAgentPromises = new Map<string, Promise<void>>();
    const bulkArchivedEntryIdByAgentId = new Map<string, string>();
    const archivedAgentIds = new Set(groups.archiveAgentTabs.map((item) => item.agentId));
    const bulkFailedAgentIds = new Set<string>();
    let bulkArchivePromise: Promise<void> | undefined;
    let bulkArchiveFailed = false;

    await closeBulkWorkspaceTabs({
      client,
      groups,
      closeTab: async (tabId, action) => {
        await whileClosing(workspaceKey, tabId, async () => {
          await action();
          return true;
        });
      },
      closeLayoutOnlyAgent: async (agentId) => {
        if (!client) {
          throw new Error(i18n.t("common.errors.daemonClientUnavailable"));
        }
        const clientId = await getOrCreateClientId();
        await client.updateAgent(agentId, {
          labels: { [getOpenAgentTabLabel(clientId)]: "false" },
        });
        const latestAgent = getAgent(serverId, agentId);
        if (resolveCloseAgentTabPolicy(latestAgent).kind === "archive-on-close") {
          archivedAgentIds.add(agentId);
          archivedAgentPromises.set(
            agentId,
            trackArchivePromise(archiveAgent(ports.queryClient, { serverId, agentId })),
          );
        }
      },
      onBulkCloseItems: (promise) => {
        const bulkArchive = applyOptimisticBulkArchive(
          ports.queryClient,
          serverId,
          groups.archiveAgentTabs.map((tab) => tab.agentId),
        );
        const reconcilePromise = promise.then((results) => {
          const failedIds = bulkArchive.applyConfirmed(results);
          for (const agentId of failedIds) {
            bulkFailedAgentIds.add(agentId);
            const entryId = bulkArchivedEntryIdByAgentId.get(agentId);
            if (entryId) closedTabs.removeEntry(workspaceKey, entryId);
          }
          if (failedIds.size > 0 && failedIds.size >= groups.archiveAgentTabs.length) {
            dismissActiveBatchToast(workspaceKey, batchId);
          }
          return undefined;
        });
        bulkArchivePromise = trackArchivePromise(
          reconcilePromise,
          () => {
            bulkArchiveFailed = true;
            bulkArchive.rollback();
            for (const id of bulkArchivedEntryIdByAgentId.values()) {
              closedTabs.removeEntry(workspaceKey, id);
            }
            dismissActiveBatchToast(workspaceKey, batchId);
          },
          () => {
            bulkArchive.settle();
          },
        );
      },
      closeWorkspaceTabWithCleanup: ({ tabId, target }) => {
        if (target && removeTab(workspaceKey, serverId, tabId, target)) {
          closedTabIds.add(tabId);
        }
      },
      logLabel,
      warn: (warning, payload) => {
        console.warn(warning, payload);
      },
    });

    const built = buildBulkClosedEntries({
      batchId: archivedAgentIds.size > 0 ? batchId : undefined,
      tabSnapshots,
      closedTabIds,
      archivedAgentIds,
      archivedAgentPromises,
      bulkArchivePromise,
      bulkArchiveFailed,
      bulkFailedAgentIds,
    });
    for (const [agentId, entryId] of built.bulkArchivedEntryIdByAgentId) {
      bulkArchivedEntryIdByAgentId.set(agentId, entryId);
    }
    closedTabs.push(workspaceKey, built.closedEntries);
    if (built.archivedCount > 0) {
      presentArchivedToast(workspaceKey, batchId, built.archivedCount);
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
