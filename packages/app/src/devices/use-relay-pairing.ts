import { useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { daemonPairingOfferQueryKey } from "@/data/daemon-pairing";
import { useFetchQuery } from "@/data/query";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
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
  const { patchConfig } = useDaemonConfig(serverId);
  const features = serverInfo?.features ?? client?.getLastServerInfoMessage()?.features;
  const supportsPairingRpc = features?.daemonStatusRpc === true;
  const canConfigureRelay = supportsPairingRpc && features?.relayConfig === true;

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
      const config = await patchConfig({ relay: { enabled: true } });
      if (!config) throw new Error(t("workspace.terminal.hostDisconnected"));
      return pairingQuery.refetch();
    },
  });

  return { supportsPairingRpc, canConfigureRelay, pairingQuery, enableRelay };
}
