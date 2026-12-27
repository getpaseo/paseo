import { daemonPairingOfferQueryKey } from "./daemon-pairing";

export function relayStatusQueryKey(serverId: string) {
  return ["relay-status", serverId] as const;
}

export function tailscaleStatusQueryKey(serverId: string) {
  return ["tailscale-status", serverId] as const;
}

export function inviteEndpointsStatusQueryKey(serverId: string) {
  return ["invite-endpoints-status", serverId] as const;
}

/** Everything the app reads about how a host can be reached. A daemon config change can alter all of it. */
export function hostConnectivityQueryKeys(serverId: string) {
  return [
    daemonPairingOfferQueryKey(serverId),
    relayStatusQueryKey(serverId),
    tailscaleStatusQueryKey(serverId),
    inviteEndpointsStatusQueryKey(serverId),
  ];
}
