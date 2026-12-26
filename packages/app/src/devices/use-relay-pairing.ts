import { useCallback, useMemo } from "react";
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

  // A new object per render would make every reader that lists the offer as a dependency start over.
  const { data, isPending: offerPending, fetchStatus, error: offerError } = pairingQuery;
  const offer = useMemo(
    () =>
      offerStateOf({
        supportsPairingRpc,
        isPending: offerPending,
        fetchStatus,
        error: offerError,
        relayEnabled: data?.relayEnabled,
        url: data?.url,
      }),
    [supportsPairingRpc, offerPending, fetchStatus, offerError, data?.relayEnabled, data?.url],
  );

  return {
    canConfigureRelay,
    offer,
    /** The offer is being read again, so what `offer` holds is the host's earlier answer. */
    isOfferFetching: pairingQuery.isFetching,
    retry,
    enableRelay: { enable, isPending, error } satisfies RelayEnabling,
  };
}

interface OfferFacts {
  supportsPairingRpc: boolean;
  isPending: boolean;
  fetchStatus: "fetching" | "paused" | "idle";
  error: Error | null;
  /** Both are undefined until the host has answered. */
  relayEnabled: boolean | undefined;
  url: string | undefined;
}

function offerStateOf(facts: OfferFacts): RelayOfferState {
  if (!facts.supportsPairingRpc) return { status: "unsupported" };
  if (facts.isPending)
    return facts.fetchStatus === "idle" ? { status: "idle" } : { status: "loading" };
  if (facts.error) return { status: "error", error: facts.error };
  if (facts.relayEnabled !== undefined && facts.url !== undefined) {
    return { status: "ready", relayEnabled: facts.relayEnabled, url: facts.url };
  }
  return { status: "idle" };
}
