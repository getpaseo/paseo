import { useTranslation } from "react-i18next";
import { accessStatusQueryKey } from "@/data/access-status";
import { useFetchQuery } from "@/data/query";
import { useHostRuntimeClient, useHostRuntimeSnapshot } from "@/runtime/host-runtime";

/**
 * The host's access status (policy and who is signed in) for this connection, fetched again when
 * the host reconnects or sends its server info again (see the push router). One query per host
 * connection: every reader of the policy shares it, and `setPolicy` writes it.
 */
export function useAccessStatus(serverId: string, enabled: boolean) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const runtimeSnapshot = useHostRuntimeSnapshot(serverId);
  const isConnected = runtimeSnapshot?.connectionStatus === "online";
  const epoch = runtimeSnapshot?.connectionEpoch ?? 0;
  return useFetchQuery({
    queryKey: accessStatusQueryKey(serverId, epoch),
    queryFn: async () => {
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      return client.getAccessStatus();
    },
    enabled: enabled && Boolean(client) && isConnected,
    dataShape: "value",
    staleTimeMs: 0,
    retry: 1,
  });
}
