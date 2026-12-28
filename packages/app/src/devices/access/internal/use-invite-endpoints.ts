import { useCallback, useMemo } from "react";
import type { DirectEndpoint } from "@getpaseo/protocol/invite-links";
import { inviteEndpointsStatusQueryKey } from "@/data/host-connectivity";
import { useHostQuery } from "@/data/host-query";
import { useAccessStatus } from "@/devices/access/use-access-status";
import { useRelayPairing, type RelayEnabling } from "@/devices/use-relay-pairing";
import { useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { toErrorMessage } from "@/utils/error-messages";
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
 * have, so its connection is left out rather than shown broken. The answers are read when the sheet
 * opens and again after a reconnect; the sheet keeps what it shows meanwhile, marked not `current`.
 */
export function useInviteEndpoints(serverId: string): {
  endpoints: InviteEndpoints | null;
  /** The account this connection signed in as; a reconnect can sign in as another one. */
  currentAccountId: string | null;
  /** True once `currentAccountId` has been confirmed on the current connection. */
  accountCurrent: boolean;
  /** Set when the current connection failed to read the signed-in account. */
  accountError: string | null;
  /** Re-reads the signed-in account after a failed status check. */
  retryAccount: () => void;
  enableRelay: RelayEnabling;
} {
  const runtime = useHostRuntimeSnapshot(serverId);
  const isConnected = runtime?.connectionStatus === "online";
  const { canConfigureRelay, offer, isOfferFetching, enableRelay } = useRelayPairing(serverId);

  const statusQuery = useHostQuery({
    serverId,
    queryKey: inviteEndpointsStatusQueryKey(serverId),
    read: (client) => client.getDaemonStatus({ includeProviders: false }),
    dataShape: "value",
    staleTimeMs: 0,
    retry: 1,
  });

  const accessQuery = useAccessStatus(serverId, true);
  const { refetch: refetchAccess } = accessQuery;
  const retryAccount = useCallback(() => {
    void refetchAccess();
  }, [refetchAccess]);

  const waitingOnRelay = offer.status === "loading";
  const current = isConnected && !statusQuery.isFetching && !isOfferFetching;
  const waitingOnStatus = statusQuery.isFetching && !statusQuery.isFetchedAfterMount;
  const relayOffer = offer.status === "ready" ? offer : null;
  const status = statusQuery.isError ? undefined : statusQuery.data;

  const canExplainRelayOff = canConfigureRelay || enableRelay.lock !== null;
  const endpoints = useMemo<InviteEndpoints | null>(() => {
    if (waitingOnRelay || waitingOnStatus) return null;
    const tailscale = status?.tailscale;
    const tailscaleAddress = tailscale?.state === "on" ? (tailscale.address ?? null) : null;
    return {
      current,
      relayPairingUrl: relayOffer?.relayEnabled && relayOffer.url ? relayOffer.url : null,
      showsRelayOff: relayOffer?.relayEnabled === false && canExplainRelayOff,
      directEndpoints: directEndpointsOf(status, tailscaleAddress),
      tailscaleEndpoint: tailscaleAddress ? { hostPort: tailscaleAddress, useTls: false } : null,
    };
  }, [canExplainRelayOff, current, relayOffer, status, waitingOnRelay, waitingOnStatus]);

  const accountError =
    !accessQuery.isFetching && accessQuery.currentConnectionError !== null
      ? toErrorMessage(accessQuery.currentConnectionError)
      : null;
  const accountCurrent = accessQuery.isCurrentConnection && accountError === null;
  const currentAccountId =
    accountError !== null ? null : (accessQuery.data?.currentAccount?.id ?? null);

  return { endpoints, currentAccountId, accountCurrent, accountError, retryAccount, enableRelay };
}
