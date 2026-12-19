import { useCallback } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { canManageDaemon } from "@/devices/can-manage-access";
import { daemonPairingOfferQueryKey } from "@/data/daemon-pairing";
import { useFetchQuery } from "@/data/query";
import { patchDaemonConfig } from "@/data/daemon-config";
import { useHostRuntimeClient, useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";

/**
 * Where the host's relay pairing offer stands. `unsupported` is a host that cannot report one and
 * `idle` is one that cannot be asked right now (not connected). `ready` with `relayEnabled: false`
 * is a host with relay off.
 */
export type RelayOfferState =
  | { status: "unsupported" }
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error"; error: Error }
  | { status: "ready"; relayEnabled: boolean; url: string };

export interface RelayEnabling {
  enable: () => void;
  isPending: boolean;
  error: Error | null;
}

/**
 * A host's relay pairing offer and the one way to turn relay on, shared by every surface that
 * pairs a device over relay. Surfaces read the offer state and call `retry` and `enableRelay`;
 * how the offer is fetched and refreshed stays here.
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
      await patchDaemonConfig({
        client,
        queryClient,
        serverId,
        patch: { relay: { enabled: true } },
      });
      return pairingQuery.refetch({ throwOnError: true });
    },
  });

  const { refetch } = pairingQuery;
  const retry = useCallback(() => {
    void refetch();
  }, [refetch]);
  const { mutate, isPending, error } = enableRelay;
  const enable = useCallback(() => mutate(), [mutate]);

  return {
    canConfigureRelay,
    offer: offerStateOf(supportsPairingRpc, pairingQuery),
    retry,
    enableRelay: { enable, isPending, error } satisfies RelayEnabling,
  };
}

function offerStateOf(
  supportsPairingRpc: boolean,
  query: {
    data: { relayEnabled: boolean; url: string } | undefined;
    isPending: boolean;
    fetchStatus: "fetching" | "paused" | "idle";
    error: Error | null;
  },
): RelayOfferState {
  if (!supportsPairingRpc) return { status: "unsupported" };
  if (query.isPending)
    return query.fetchStatus === "idle" ? { status: "idle" } : { status: "loading" };
  if (query.error) return { status: "error", error: query.error };
  if (query.data)
    return { status: "ready", relayEnabled: query.data.relayEnabled, url: query.data.url };
  return { status: "idle" };
}
