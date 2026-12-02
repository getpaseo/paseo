import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  applyWorkspaceTabLayoutOperations,
  MAX_WORKSPACE_SHARED_TABS,
  type WorkspaceTabLayoutOperation,
  type WorkspaceTabLayoutState,
} from "@getpaseo/protocol/workspace-tab-layout";
import { useWorkspaceLayoutStore } from "./workspace-layout-store";
import { diffWorkspaceTabLayout } from "./workspace-tab-sync-layout";

const COALESCE_MS = 50;

interface WorkspaceTabSyncStatus {
  connected: boolean;
  canWrite: boolean;
  hasWorkspace: boolean;
  desktop: boolean;
  syncSplits: boolean;
  state?: WorkspaceTabLayoutState;
}

export function createWorkspaceTabSync(input: {
  client: Pick<DaemonClient, "applyWorkspaceTabLayout" | "getLastServerInfoMessage">;
  workspaceId: string;
  workspaceKey: string;
  onReady: (ready: boolean) => void;
  onError: (error: unknown) => void;
  store?: typeof useWorkspaceLayoutStore;
}) {
  const { client, workspaceId, workspaceKey, store = useWorkspaceLayoutStore } = input;
  let status: WorkspaceTabSyncStatus | undefined;
  let remote: WorkspaceTabLayoutState | undefined;
  let sending: WorkspaceTabLayoutOperation[] = [];
  let applying = false;
  let busy = false;
  let stopped = false;
  let failed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const suppressedTerminals = new Set<string>();

  function pending() {
    return store.getState().pendingSharedTabEditsByWorkspace[workspaceKey] ?? [];
  }

  function localEdits() {
    return store.getState().localSharedTabEditsByWorkspace[workspaceKey] ?? [];
  }

  function renderRemote() {
    if (!remote || stopped || !status) return;
    const { canWrite, syncSplits } = status;
    const projected = applyWorkspaceTabLayoutOperations(
      remote,
      canWrite ? [...sending, ...pending()] : localEdits(),
      syncSplits,
    );
    const local = store.getState().projectSharedTabLayout(workspaceKey, syncSplits);
    if (
      JSON.stringify(local) ===
      JSON.stringify({ ...projected, split: syncSplits ? projected.split : undefined })
    ) {
      return;
    }
    applying = true;
    try {
      store.getState().mergeSharedTabLayout(workspaceKey, projected, syncSplits);
    } finally {
      applying = false;
    }
  }

  function accept(state: WorkspaceTabLayoutState | undefined) {
    if (!state || (remote && state.revision <= remote.revision)) return;
    const terminals = new Set(
      state.tabs.flatMap((tab) => (tab.target.kind === "terminal" ? [tab.target.terminalId] : [])),
    );
    for (const tab of remote?.tabs ?? []) {
      if (tab.target.kind === "terminal" && !terminals.has(tab.target.terminalId)) {
        suppressedTerminals.add(tab.target.terminalId);
      }
    }
    for (const terminalId of terminals) suppressedTerminals.delete(terminalId);
    remote = state;
  }

  function ready() {
    input.onReady(Boolean(status?.hasWorkspace && (remote || !status.canWrite || failed)));
  }

  function canFlush() {
    return Boolean(
      !busy &&
      !stopped &&
      !failed &&
      status?.connected &&
      status.hasWorkspace &&
      status.canWrite &&
      // The session replica can still hold the previous handshake during reconnect.
      client.getLastServerInfoMessage()?.permissions?.includes("workspace.write") &&
      (!remote || pending().length > 0),
    );
  }

  function schedule() {
    if (timer || !canFlush()) return;
    timer = setTimeout(() => {
      timer = undefined;
      void flush();
    }, COALESCE_MS);
  }

  async function flush() {
    if (!canFlush() || !status) return;
    const { desktop, syncSplits } = status;
    const seed = remote
      ? undefined
      : store.getState().projectSharedTabLayout(workspaceKey, syncSplits);
    const queued = pending();
    sending = queued.slice(0, MAX_WORKSPACE_SHARED_TABS);
    busy = true;
    // Keep unsent operations across navigation. An in-flight move has an ambiguous outcome on
    // disconnect, so replaying it could undo a later move from another client.
    if (sending.length) {
      store.getState().setPendingSharedTabEdits(workspaceKey, queued.slice(sending.length));
    }
    try {
      accept(
        await client.applyWorkspaceTabLayout({ workspaceId, desktop, seed, operations: sending }),
      );
    } catch (error) {
      failed = true;
      if (!stopped && status.connected) input.onError(error);
    } finally {
      busy = false;
      sending = [];
      if (!stopped) {
        renderRemote();
        if (!failed) ensureSplit();
        ready();
        schedule();
      }
    }
  }

  function ensureSplit() {
    if (
      !status?.canWrite ||
      !status.syncSplits ||
      !remote ||
      remote.split ||
      sending.some((op) => op.kind === "split") ||
      pending().some((op) => op.kind === "split")
    ) {
      return;
    }
    const { split } = store.getState().projectSharedTabLayout(workspaceKey, true);
    if (split) {
      store
        .getState()
        .setPendingSharedTabEdits(workspaceKey, [
          ...pending(),
          { kind: "split", split, ifMissing: true },
        ]);
    }
  }

  const unsubscribe = store.subscribe((next, previous) => {
    if (
      !status ||
      applying ||
      (next.layoutByWorkspace[workspaceKey] === previous.layoutByWorkspace[workspaceKey] &&
        next.hiddenAgentIdsByWorkspace[workspaceKey] ===
          previous.hiddenAgentIdsByWorkspace[workspaceKey] &&
        next.pinnedAgentIdsByWorkspace[workspaceKey] ===
          previous.pinnedAgentIdsByWorkspace[workspaceKey] &&
        next.splitSizesByWorkspace[workspaceKey] === previous.splitSizesByWorkspace[workspaceKey] &&
        next.explorerSidebarPaneIdByWorkspace[workspaceKey] ===
          previous.explorerSidebarPaneIdByWorkspace[workspaceKey])
    )
      return;
    if (
      next.retainedFileClose !== previous.retainedFileClose &&
      next.retainedFileClose?.workspaceKey === workspaceKey
    ) {
      renderRemote();
      return;
    }
    const { canWrite, syncSplits } = status;
    const operations = diffWorkspaceTabLayout(
      previous.projectSharedTabLayout(workspaceKey, syncSplits, previous),
      next.projectSharedTabLayout(workspaceKey, syncSplits, next),
      next.tabMove !== previous.tabMove && next.tabMove?.workspaceKey === workspaceKey
        ? next.tabMove.tabId
        : undefined,
    );
    if (!operations.length) return;
    if (canWrite) {
      next.setPendingSharedTabEdits(workspaceKey, [...pending(), ...operations]);
      schedule();
    } else {
      next.setLocalSharedTabEdits(workspaceKey, [...localEdits(), ...operations]);
    }
  });

  return {
    update(next: WorkspaceTabSyncStatus) {
      const reconnect = !status?.connected && next.connected;
      const wasWritable = status?.canWrite;
      status = next;
      if (reconnect) failed = false;
      if (next.canWrite && !wasWritable && localEdits().length) {
        store.getState().setLocalSharedTabEdits(workspaceKey, []);
      }
      if (!next.canWrite && next.connected && pending().length) {
        store.getState().setLocalSharedTabEdits(workspaceKey, [...pending(), ...localEdits()]);
        store.getState().setPendingSharedTabEdits(workspaceKey, []);
      }
      accept(next.state);
      renderRemote();
      ensureSplit();
      ready();
      schedule();
    },
    allowsAutoOpenTerminal(terminalId: string) {
      return !suppressedTerminals.has(terminalId);
    },
    dispose() {
      if (timer) clearTimeout(timer);
      // A gesture can change routes in the same tick. Flush now, or leave unsent edits queued.
      void flush();
      stopped = true;
      unsubscribe();
    },
  };
}
