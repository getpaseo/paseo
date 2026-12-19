import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { canManageDaemon } from "@/devices/can-manage-access";
import { daemonPairingOfferQueryKey } from "@/data/daemon-pairing";
import { useFetchQuery } from "@/data/query";
import { daemonConfigQueryKey } from "@/data/daemon-config";
import { useHostRuntimeClient, useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";

/**
 * A host's relay pairing offer and the one way to turn relay on, shared by every surface that
 * pairs a device over relay.
 */
export function useRelayPairing(serverId: string) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeSnapshot(serverId)?.connectionStatus === "online";
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo ?? null);
  const queryClient = useQueryClient();
  const lastServerInfo = serverInfo ?? client?.getLastServerInfoMessage();
  const features = lastServerInfo?.features;
  const mayManageDaemon = canManageDaemon(lastServerInfo?.permissions);
  const supportsPairingRpc = features?.daemonStatusRpc === true;
  const canConfigureRelay = supportsPairingRpc && features?.relayConfig === true && mayManageDaemon;

  const pairingQuery = useFetchQuery({
    queryKey: daemonPairingOfferQueryKey(serverId),
    queryFn: async () => {
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      return client.getDaemonPairingOffer();
    },
    enabled: supportsPairingRpc && Boolean(client && isConnected),
    dataShape: "value",
    staleTimeMs: 5 * 60 * 1000,
    retry: 1,
  });

  const enableRelay = useMutation({
    mutationFn: async () => {
      if (client?.getLastServerInfoMessage()?.features?.relayConfig !== true) {
        throw new Error(t("pairing.device.updateRequired"));
      }
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      const result = await client.patchDaemonConfig({ relay: { enabled: true } });
      queryClient.setQueryData(daemonConfigQueryKey(serverId), result.config);
      return pairingQuery.refetch({ throwOnError: true });
    },
  });

  return { supportsPairingRpc, canConfigureRelay, pairingQuery, enableRelay };
}
