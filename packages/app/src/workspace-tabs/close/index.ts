import { useEffect } from "react";
import { useStore } from "zustand";
import { useToast } from "@/contexts/toast-api-context";
import { queryClient } from "@/data/query-client";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { confirmDialog } from "@/utils/confirm-dialog";
import { createWorkspaceTabClose, type BulkCloseScope } from "./internal/command";

export type { BulkCloseScope };

const NO_CLOSING_TAB_IDS: ReadonlySet<string> = new Set();
let showError: ((message: string) => void) | null = null;

const workspaceTabClose = createWorkspaceTabClose({
  confirm: confirmDialog,
  reportError: (message) => {
    if (showError) showError(message);
    else console.warn("[workspaceTabClose]", message);
  },
  getClient: (serverId) => getHostRuntimeStore().getClient(serverId),
  queryClient,
});

/**
 * Closing a workspace tab the way its close button does: the unsaved-work and destructive
 * prompts, then the teardown of what the tab owns. Callable from anywhere in the app.
 */
export const closeWorkspaceTab = workspaceTabClose.closeTab;
export const closeWorkspaceTabs = workspaceTabClose.closeTabs;
export const closeWorkspacePane = workspaceTabClose.closePane;

/** Tabs whose close is waiting on the user or the daemon. */
export function useClosingWorkspaceTabIds(workspaceKey: string | null): ReadonlySet<string> {
  return useStore(
    workspaceTabClose.closing,
    (state) => (workspaceKey ? state[workspaceKey] : undefined) ?? NO_CLOSING_TAB_IDS,
  );
}

/** Shows close failures as app toasts. Mounted once, under the app's toast provider. */
export function WorkspaceTabCloseErrorToasts(): null {
  const toast = useToast();
  useEffect(() => {
    showError = toast.error;
    return () => {
      showError = null;
    };
  }, [toast]);
  return null;
}
