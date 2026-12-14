import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import * as Clipboard from "expo-clipboard";
import { useToast } from "@/contexts/toast-context";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";

export function useCanCopySessionFile(serverId: string | null, target?: WorkspaceTabTarget) {
  return useSessionStore((state) => {
    if (!serverId || target?.kind !== "agent") return false;
    const session = state.sessions[serverId];
    if (!session?.serverInfo?.features?.agentSessionFile) return false;
    const agent = session.agents.get(target.agentId);
    return Boolean(
      agent?.persistence?.sessionId &&
      agent.capabilities.supportsSessionFilePath &&
      !agent.archivedAt,
    );
  });
}

export function useCopySessionFile(serverId: string, target?: WorkspaceTabTarget) {
  const { t } = useTranslation();
  const toast = useToast();
  const enabled = useCanCopySessionFile(serverId, target);
  const agentId = target?.kind === "agent" ? target.agentId : null;
  const copy = useCallback(async () => {
    if (!enabled || !agentId) return;
    const client = getHostRuntimeStore().getSnapshot(serverId)?.client;
    if (!client) {
      toast.error(t("workspace.terminal.hostDisconnected"));
      return;
    }
    try {
      const path = await client.getAgentSessionFile(agentId);
      if (!path) {
        toast.error(t("workspace.tabs.toasts.sessionFileUnavailable"));
        return;
      }
      if (await Clipboard.setStringAsync(path)) {
        toast.copied(t("workspace.tabs.toasts.sessionFileCopiedLabel"));
      } else {
        toast.error(t("workspace.tabs.toasts.copyFailed"));
      }
    } catch {
      toast.error(t("workspace.tabs.toasts.copyFailed"));
    }
  }, [agentId, enabled, serverId, t, toast]);
  return enabled ? copy : undefined;
}
