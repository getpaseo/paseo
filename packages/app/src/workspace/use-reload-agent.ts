import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { useToast } from "@/contexts/toast-context";
import {
  getHostRuntimeStore,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
} from "@/runtime/host-runtime";

/**
 * Why each agent's last Reload agent failed. The toast goes away and the host records nothing on
 * the agent, so the app keeps the reason for the agent's own screen.
 */
const useReloadFailures = create<Partial<Record<string, string>>>(() => ({}));

function reloadKey(serverId: string, agentId: string): string {
  return `${serverId}:${agentId}`;
}

export function useReloadFailure(serverId: string, agentId: string): string | null {
  return useReloadFailures((failures) => failures[reloadKey(serverId, agentId)] ?? null);
}

export function clearReloadFailure(serverId: string, agentId: string): void {
  useReloadFailures.setState({ [reloadKey(serverId, agentId)]: undefined });
}

/**
 * Reloads an agent from its provider and shows the host's copy of the chat in place of the loaded
 * one, reporting by toast. A failure also stays readable through `useReloadFailure`.
 */
export function useReloadAgent(serverId: string): (agentId: string) => Promise<void> {
  const { t } = useTranslation();
  const toast = useToast();
  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);

  return useCallback(
    async (agentId: string) => {
      if (!client || !isConnected) {
        toast.error(t("workspace.terminal.hostDisconnected"));
        return;
      }

      clearReloadFailure(serverId, agentId);
      toast.show(t("workspace.tabs.toasts.reloadingAgent"), { durationMs: null });
      try {
        const refreshed = await client.refreshAgent(agentId);
        await getHostRuntimeStore().replaceAgentTimeline(serverId, agentId);
        if (refreshed.historyDiverged) {
          toast.show(t("workspace.tabs.toasts.reloadedAgentHistoryDiverged"), {
            variant: "warning",
          });
        } else {
          toast.show(t("workspace.tabs.toasts.reloadedAgent"), { variant: "success" });
        }
      } catch (error) {
        const message =
          error instanceof Error ? error.message : t("workspace.tabs.toasts.failedToReloadAgent");
        useReloadFailures.setState({ [reloadKey(serverId, agentId)]: message });
        toast.error(message);
      }
    },
    [client, isConnected, serverId, toast, t],
  );
}
