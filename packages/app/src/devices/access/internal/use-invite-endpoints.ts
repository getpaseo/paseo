import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { DirectEndpoint } from "@getpaseo/protocol/invite-links";
import { useFetchQuery } from "@/data/query";
import { useAccessStatus } from "@/devices/access/use-access-status";
import { useRelayPairing, type RelayEnabling } from "@/devices/use-relay-pairing";
import { useSessionStore } from "@/stores/session-store";
import { useHostRuntimeClient, useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import type { InviteEndpoints } from "./invite-form-model";
import { signInRulesOf } from "@getpaseo/protocol/sign-in-status";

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
 * when the form opens and again after a reconnect; the sign-in rules also follow the host while it
 * is open.
 */
export function useInviteEndpoints(serverId: string): {
  endpoints: InviteEndpoints | null;
  /** The account this connection signed in as; a reconnect can sign in as another one. */
  currentAccountId: string | null;
  enableRelay: RelayEnabling;
} {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const runtime = useHostRuntimeSnapshot(serverId);
  const isConnected = runtime?.connectionStatus === "online";
  const epoch = runtime?.connectionEpoch ?? 0;
  const passwordConfigured = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.passwordConfigured === true,
  );
  const { canConfigureRelay, offer, enableRelay } = useRelayPairing(serverId);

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

  const accessQuery = useAccessStatus(serverId, true);

  const waitingOnRelay = offer.status === "loading";
  // The listeners change while the sheet is closed (Tailscale on Devices, a restart), so the
  // answer cached from the last open is never offered: the form waits for this open's read, and a
  // read that failed leaves no addresses rather than the stale ones.
  // The access status is also read again while the form is open, when the host's rules change. The
  // form keeps what it shows until that answer arrives.
  const waitingOnAccess = accessQuery.isFetching && !accessQuery.isFetchedAfterMount;
  const waitingOnStatus = statusQuery.isFetching || waitingOnAccess;
  const relayOffer = offer.status === "ready" ? offer : null;
  const status = statusQuery.isError ? undefined : statusQuery.data;

  const endpoints = useMemo<InviteEndpoints | null>(() => {
    if (waitingOnRelay || waitingOnStatus) return null;
    const tailscale = status?.tailscale;
    const tailscaleAddress = tailscale?.state === "on" ? (tailscale.address ?? null) : null;
    const policy = accessQuery.isError ? undefined : accessQuery.data?.policy;
    return {
      signInRules: policy ? signInRulesOf(policy, passwordConfigured) : null,
      relayPairingUrl: relayOffer?.relayEnabled && relayOffer.url ? relayOffer.url : null,
      canEnableRelay: canConfigureRelay && relayOffer?.relayEnabled === false,
      directEndpoints: directEndpointsOf(status, tailscaleAddress),
      tailscaleEndpoint: tailscaleAddress ? { hostPort: tailscaleAddress, useTls: false } : null,
    };
  }, [
    accessQuery.data,
    accessQuery.isError,
    canConfigureRelay,
    relayOffer,
    passwordConfigured,
    status,
    waitingOnRelay,
    waitingOnStatus,
  ]);

  const currentAccountId =
    isConnected && !accessQuery.isError ? (accessQuery.data?.currentAccount?.id ?? null) : null;

  return { endpoints, currentAccountId, enableRelay };
}
