import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useMutation } from "@tanstack/react-query";
import { useToast } from "@/contexts/toast-context";
import { planPinnedSidebarReorder, readPinOrder } from "@/hooks/use-sidebar-pins";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSidebarOrderStore } from "@/stores/sidebar-order-store";

// Everything the pin toggle actually needs. Kept narrower than SidebarWorkspaceEntry so the
// global keyboard handler can build one from the active route selection without a sidebar row.
export type PinnableWorkspace = Pick<
  SidebarWorkspaceEntry,
  "serverId" | "workspaceId" | "workspaceKey" | "pinnedAt"
>;

export type ToggleSidebarWorkspacePin = (workspace: PinnableWorkspace) => void;

// Module scope, not a per-hook ref: the sidebar row menus and the global keyboard shortcut each
// hold their own controller instance, and a per-instance guard would let a keypress and a menu
// click fire two concurrent, opposite setWorkspacePinned calls for the same workspace.
const pendingWorkspaceKeys = new Set<string>();

export function useSidebarWorkspacePinController(): ToggleSidebarWorkspacePin {
  const { t } = useTranslation();
  const toast = useToast();
  const mutation = useMutation({
    mutationFn: async ({
      workspace,
      pinned,
    }: {
      workspace: PinnableWorkspace;
      pinned: boolean;
    }) => {
      const client = getHostRuntimeStore().getClient(workspace.serverId);
      if (!client) {
        throw new Error(t("sidebar.workspace.toasts.hostDisconnected"));
      }
      await client.setWorkspacePinned(workspace.workspaceId, pinned);
    },
    onError: (error) => {
      toast.error(
        error instanceof Error ? error.message : t("sidebar.workspace.toasts.hostDisconnected"),
      );
    },
    onSettled: (_data, _error, { workspace }) => {
      pendingWorkspaceKeys.delete(workspace.workspaceKey);
    },
  });
  const mutate = mutation.mutate;

  return useCallback(
    (workspace: PinnableWorkspace) => {
      if (pendingWorkspaceKeys.has(workspace.workspaceKey)) {
        return;
      }
      pendingWorkspaceKeys.add(workspace.workspaceKey);
      mutate({ workspace, pinned: workspace.pinnedAt == null });
    },
    [mutate],
  );
}

export function usePinnedWorkspaceReorder() {
  const { t } = useTranslation();
  const toast = useToast();

  return useCallback(
    (reordered: string[], movedKey: string) => {
      const { getPinnedWorkspaceOrder, setPinnedWorkspaceOrder } = useSidebarOrderStore.getState();
      const localOrder = getPinnedWorkspaceOrder();
      const current = readPinOrder(localOrder);
      if (
        !current.allPinnedChats.some(
          (row) => current.keys.pinnedSortKeyByKey?.[row.workspaceKey] !== undefined,
        )
      )
        return false;
      const plan = planPinnedSidebarReorder({
        current,
        reordered,
        localOrder,
        movedKey,
        now: new Date().toISOString(),
      });
      if (plan.localOrder) setPinnedWorkspaceOrder(plan.localOrder);
      for (const [serverId, keysByWorkspaceId] of plan.keysByHost) {
        const client = getHostRuntimeStore().getClient(serverId);
        if (!client) {
          toast.error(t("sidebar.workspace.toasts.hostDisconnected"));
          continue;
        }
        void client.setWorkspacePinnedSortKeys(keysByWorkspaceId).catch((error) => {
          toast.error(
            error instanceof Error ? error.message : t("sidebar.workspace.toasts.hostDisconnected"),
          );
        });
      }
      return true;
    },
    [t, toast],
  );
}
