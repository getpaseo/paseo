import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { DirectEndpoint } from "@getpaseo/protocol/invite-links";
import { useFetchQuery } from "@/data/query";
import { useRelayPairing } from "@/devices/use-relay-pairing";
import { useSessionStore } from "@/stores/session-store";
import { useHostRuntimeClient, useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import type { InviteEndpoints } from "./invite-form-model";

/** A TCP listener is `host:port`; anything else (a socket path) has no address to share. */
const TCP_ADDRESS = /^[^\s/]+:\d+$/;

interface ListenerStatus {
  listen: string | null;
  extraListeners?: { address: string; state: string }[];
}

/**
 * Every TCP address the host serves: its main listeners (`listen` is comma separated) and the
 * extra ones that are up. The Tailscale listener is its own connection, so it is left out here.
 */
function directEndpointsOf(
  status: ListenerStatus | undefined,
  tailscaleAddress: string | null,
): DirectEndpoint[] {
  if (!status) return [];
  const addresses = [
    ...(status.listen?.split(",") ?? []),
    ...(status.extraListeners ?? [])
      .filter((listener) => listener.state === "listening")
      .map((listener) => listener.address),
  ]
    .map((address) => address.trim())
    .filter((address) => TCP_ADDRESS.test(address) && address !== tailscaleAddress);
  return [...new Set(addresses)].map((hostPort) => ({ hostPort, useTls: false }));
}

/**
 * How an invitee can reach this host: its relay offer, its TCP listeners and its tailnet address.
 * Null while the host is still answering. A source that fails is the same as one the host does not
 * have, so its connection is left out of the form rather than shown broken. The answers are read
 * when the form opens and again after a reconnect.
 */
export function useInviteEndpoints(serverId: string): {
  endpoints: InviteEndpoints | null;
  enableRelay: ReturnType<typeof useRelayPairing>["enableRelay"];
} {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const runtime = useHostRuntimeSnapshot(serverId);
  const isConnected = runtime?.connectionStatus === "online";
  const epoch = runtime?.connectionEpoch ?? 0;
  const passwordConfigured = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.passwordConfigured === true,
  );
  const { supportsPairingRpc, canConfigureRelay, pairingQuery, enableRelay } =
    useRelayPairing(serverId);

  const statusQuery = useFetchQuery({
    queryKey: ["invite-endpoints-status", serverId, epoch],
    queryFn: async () => {
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      return client.getDaemonStatus({ includeProviders: false });
    },
    enabled: Boolean(client && isConnected),
    dataShape: "value",
    staleTimeMs: 0,
    retry: 1,
  });

  // A query that cannot run (the host is not connected) is not one worth waiting for.
  const accessQuery = useFetchQuery({
    queryKey: ["invite-endpoints-access", serverId, epoch],
    queryFn: async () => {
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      return client.getAccessStatus();
    },
    enabled: Boolean(client && isConnected),
    dataShape: "value",
    staleTimeMs: 0,
    retry: 1,
  });

  const waitingOnRelay =
    supportsPairingRpc && pairingQuery.isPending && pairingQuery.fetchStatus !== "idle";
  // The listeners change while the sheet is closed (Tailscale on Devices, a restart), so the
  // answer cached from the last open is never offered: the form waits for this open's read, and a
  // read that failed leaves no addresses rather than the stale ones.
  const waitingOnStatus = statusQuery.isFetching || accessQuery.isFetching;
  const offer = pairingQuery.data;
  const status = statusQuery.isError ? undefined : statusQuery.data;

  const endpoints = useMemo<InviteEndpoints | null>(() => {
    if (waitingOnRelay || waitingOnStatus) return null;
    const tailscale = status?.tailscale;
    const tailscaleAddress = tailscale?.state === "on" ? (tailscale.address ?? null) : null;
    const policy = accessQuery.isError ? undefined : accessQuery.data?.policy;
    return {
      admission: policy
        ? {
            protectionOff: policy.mode === "open",
            relayRequiresAuth: policy.relayRequiresAuth,
            passwordConfigured,
          }
        : null,
      relayPairingUrl: offer?.relayEnabled && offer.url ? offer.url : null,
      canEnableRelay: canConfigureRelay && offer?.relayEnabled === false,
      directEndpoints: directEndpointsOf(status, tailscaleAddress),
      tailscaleEndpoint: tailscaleAddress ? { hostPort: tailscaleAddress, useTls: false } : null,
    };
  }, [
    accessQuery.data,
    accessQuery.isError,
    canConfigureRelay,
    offer,
    passwordConfigured,
    status,
    waitingOnRelay,
    waitingOnStatus,
  ]);

  return { endpoints, enableRelay };
}
