import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { DirectEndpoint } from "@getpaseo/protocol/invite-links";
import { useFetchQuery } from "@/data/query";
import { useHostRuntimeClient, useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useRelayPairing } from "@/devices/use-relay-pairing";
import type { InviteEndpoints } from "./invite-form-model";

/** A TCP listener is `host:port`; anything else (a socket path) has no address to share. */
function directEndpointOfListen(listen: string | null): DirectEndpoint | null {
  const main = listen?.split(",", 1)[0]?.trim();
  return main ? { hostPort: main, useTls: false } : null;
}

/**
 * How a teammate can reach this host: its relay offer, its TCP listener and its tailnet address.
 * Null while the host is still answering. A source that fails is the same as one the host does not
 * have, so its connection is left out of the form rather than shown broken.
 */
export function useInviteEndpoints(serverId: string): {
  endpoints: InviteEndpoints | null;
  enableRelay: ReturnType<typeof useRelayPairing>["enableRelay"];
} {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeSnapshot(serverId)?.connectionStatus === "online";
  const { supportsPairingRpc, canConfigureRelay, pairingQuery, enableRelay } =
    useRelayPairing(serverId);

  const statusQuery = useFetchQuery({
    queryKey: ["invite-endpoints-status", serverId],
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
  const waitingOnRelay =
    supportsPairingRpc && pairingQuery.isPending && pairingQuery.fetchStatus !== "idle";
  const waitingOnStatus = statusQuery.isPending && statusQuery.fetchStatus !== "idle";
  const offer = pairingQuery.data;
  const status = statusQuery.data;

  const endpoints = useMemo<InviteEndpoints | null>(() => {
    if (waitingOnRelay || waitingOnStatus) return null;
    const tailscale = status?.tailscale;
    return {
      relayPairingUrl: offer?.relayEnabled && offer.url ? offer.url : null,
      canEnableRelay: canConfigureRelay && offer?.relayEnabled === false,
      directEndpoint: directEndpointOfListen(status?.listen ?? null),
      tailscaleEndpoint:
        tailscale?.state === "on" && tailscale.address
          ? { hostPort: tailscale.address, useTls: false }
          : null,
    };
  }, [canConfigureRelay, offer, status, waitingOnRelay, waitingOnStatus]);

  return { endpoints, enableRelay };
}
