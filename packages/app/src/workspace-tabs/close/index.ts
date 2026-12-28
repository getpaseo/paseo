import { useEffect } from "react";
import { useStore } from "zustand";
import type { ToastApi } from "@/components/toast-host";
import { useToast } from "@/contexts/toast-api-context";
import { queryClient } from "@/data/query-client";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { confirmDialog } from "@/utils/confirm-dialog";
import { showAgentArchivedToast } from "./internal/agent-archived-toast";
import { createWorkspaceTabClose, type BulkCloseScope } from "./internal/command";

export type { BulkCloseScope };

export interface WorkspacePendingTerminals {
  has(terminalId: string): boolean;
  cancel(terminalId: string): void;
}

export interface PendingTerminalsRegistry {
  register(workspaceKey: string, handler: WorkspacePendingTerminals): () => void;
  has(workspaceKey: string, terminalId: string): boolean;
  cancel(workspaceKey: string, terminalId: string): void;
}

export function createPendingTerminalsRegistry(): PendingTerminalsRegistry {
  const byWorkspace = new Map<string, WorkspacePendingTerminals>();
  return {
    register(workspaceKey, handler) {
      byWorkspace.set(workspaceKey, handler);
      return () => {
        if (byWorkspace.get(workspaceKey) === handler) {
          byWorkspace.delete(workspaceKey);
        }
      };
    },
    has: (workspaceKey, terminalId) => byWorkspace.get(workspaceKey)?.has(terminalId) ?? false,
    cancel(workspaceKey, terminalId) {
      byWorkspace.get(workspaceKey)?.cancel(terminalId);
    },
  };
}

const NO_CLOSING_TAB_IDS: ReadonlySet<string> = new Set();
const pendingTerminalsRegistry = createPendingTerminalsRegistry();
let appToast: ToastApi | null = null;

/** Registers a workspace's pending terminal creations so every tab/pane close cancels them. */
export const registerWorkspacePendingTerminals = pendingTerminalsRegistry.register;

const workspaceTabClose = createWorkspaceTabClose({
  confirm: confirmDialog,
  reportError: (message) => {
    if (appToast) appToast.error(message);
    else console.warn("[workspaceTabClose]", message);
  },
  reportWarning: (message) => {
    if (appToast) appToast.show(message, { variant: "warning" });
    else console.warn("[workspaceTabClose]", message);
  },
  getClient: (serverId) => getHostRuntimeStore().getClient(serverId),
  setAgentArchiveDesired: (serverId, agentId, desired, options) =>
    getHostRuntimeStore().setAgentArchiveDesired(serverId, agentId, desired, options),
  setAgentArchiveDesiredBatch: (items, options) =>
    getHostRuntimeStore().setAgentArchiveDesiredBatch(items, options),
  isAgentArchiving: (serverId, agentId) =>
    getHostRuntimeStore().isAgentArchiving(serverId, agentId),
  showAgentArchivedToast: (input) =>
    appToast ? showAgentArchivedToast(appToast, input) : () => {},
  pendingTerminals: pendingTerminalsRegistry,
  queryClient,
});

/**
 * Closing a workspace tab the way its close button does: the unsaved-work and destructive
 * prompts, then the teardown of what the tab owns. Callable from anywhere in the app.
 */
export const closeWorkspaceTab = workspaceTabClose.closeTab;
export const closeWorkspaceTabs = workspaceTabClose.closeTabs;
export const closeWorkspacePane = workspaceTabClose.closePane;
export const reopenClosedWorkspaceTab = workspaceTabClose.reopenClosedTab;

/** Tabs whose close is waiting on the user or the daemon. */
export function useClosingWorkspaceTabIds(workspaceKey: string | null): ReadonlySet<string> {
  return useStore(
    workspaceTabClose.closing,
    (state) => (workspaceKey ? state[workspaceKey] : undefined) ?? NO_CLOSING_TAB_IDS,
  );
}

/** Whether this workspace has at least one closed tab on its reopen stack. */
export function useCanReopenClosedWorkspaceTab(workspaceKey: string | null): boolean {
  return useStore(workspaceTabClose.closedTabs, (state) =>
    Boolean(workspaceKey && (state[workspaceKey]?.length ?? 0) > 0),
  );
}

/** Reads whether this workspace has a closed tab synchronously for shortcut dispatch. */
export function canReopenClosedWorkspaceTabNow(workspaceKey: string | null): boolean {
  if (!workspaceKey) return false;
  return (workspaceTabClose.closedTabs.getState()[workspaceKey]?.length ?? 0) > 0;
}

/** Shows close failures and undo prompts as app toasts. Mounted once, under the app's toast provider. */
export function WorkspaceTabCloseErrorToasts(): null {
  const toast = useToast();
  useEffect(() => {
    appToast = toast;
    return () => {
      appToast = null;
    };
  }, [toast]);
  return null;
}
