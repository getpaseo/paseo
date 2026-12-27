import { useCallback, useMemo } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { canManageDaemon } from "@/devices/can-manage-access";
import { daemonPairingOfferQueryKey } from "@/data/daemon-pairing";
import { useHostQuery } from "@/data/host-query";
import { patchDaemonConfig } from "@/data/daemon-config";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { useRelayStatus } from "./use-relay-status";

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

/** Relay was set when the host started. `source` names what set it, when the host can say. */
export interface RelayLock {
  source: string | undefined;
}

export interface RelayEnabling {
  /** Relay is off and has to stay off until the host starts without what set it. */
  lock: RelayLock | null;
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
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo ?? null);
  const queryClient = useQueryClient();
  const lastServerInfo = serverInfo ?? client?.getLastServerInfoMessage();
  const features = lastServerInfo?.features;
  const mayManageDaemon = canManageDaemon(lastServerInfo?.permissions);
  const supportsPairingRpc = features?.daemonStatusRpc === true;

  const pairingQuery = useHostQuery({
    serverId,
    queryKey: daemonPairingOfferQueryKey(serverId),
    read: (hostClient) => hostClient.getDaemonPairingOffer(),
    enabled: supportsPairingRpc,
    dataShape: "value",
    staleTimeMs: 5 * 60 * 1000,
    retry: 1,
  });

  // Only a host with live relay controls can say that relay was fixed when it started.
  const relayLock = useRelayLock(
    serverId,
    features?.relayControls === true &&
      mayManageDaemon &&
      pairingQuery.data?.relayEnabled === false,
  );
  const { lock } = relayLock;
  const canConfigureRelay =
    supportsPairingRpc && features?.relayConfig === true && mayManageDaemon && lock === null;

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
  const { retry: retryLock } = relayLock;
  const retry = useCallback(() => {
    void refetch();
    retryLock?.();
  }, [refetch, retryLock]);
  const { mutate, isPending, error } = enableRelay;
  const enable = useCallback(() => mutate(), [mutate]);

  // A new object per render would make every reader that lists the offer as a dependency start over.
  const { data, isPending: offerPending, fetchStatus, error: offerError } = pairingQuery;
  const offer = useMemo(
    () =>
      offerStateOf({
        supportsPairingRpc,
        // Until the lock is known, an offer to turn relay on could be one the host refuses.
        isPending: offerPending || relayLock.isPending,
        fetchStatus: relayLock.isPending ? relayLock.fetchStatus : fetchStatus,
        error: offerError ?? relayLock.error,
        relayEnabled: data?.relayEnabled,
        url: data?.url,
      }),
    [
      supportsPairingRpc,
      offerPending,
      relayLock.isPending,
      relayLock.fetchStatus,
      relayLock.error,
      fetchStatus,
      offerError,
      data?.relayEnabled,
      data?.url,
    ],
  );

  return {
    canConfigureRelay,
    offer,
    /** The offer is being read again, so what `offer` holds is the host's earlier answer. */
    isOfferFetching: pairingQuery.isFetching,
    retry,
    enableRelay: { lock, enable, isPending, error } satisfies RelayEnabling,
  };
}

/** What keeps relay off, read only while `needed`: nothing is pending or failed otherwise. */
function useRelayLock(serverId: string, needed: boolean) {
  const { data, isPending, fetchStatus, error, refetch } = useRelayStatus(serverId, needed);
  const isLocked = data?.lockedBy === "launch";
  const lockedBySource = data?.lockedBySource;
  const lock = useMemo<RelayLock | null>(
    () => (isLocked ? { source: lockedBySource } : null),
    [isLocked, lockedBySource],
  );
  const readError = needed && !data ? error : null;
  const retry = useCallback(() => void refetch(), [refetch]);
  return {
    lock,
    isPending: needed && isPending,
    fetchStatus,
    error: readError,
    /** Reads it again after a failure. */
    retry: readError ? retry : null,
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
