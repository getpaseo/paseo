import { daemonPairingOfferQueryKey } from "./daemon-pairing";

export function hostStatusQueryKey(serverId: string) {
  return ["host-status", serverId] as const;
}

/**
 * Apart from the host status because the invite sheet makes no invite while this is being read,
 * and the host status is read every few seconds.
 */
export function inviteEndpointsStatusQueryKey(serverId: string) {
  return ["invite-endpoints-status", serverId] as const;
}

/** Everything the app reads about how a host can be reached. A daemon config change can alter all of it. */
export function hostConnectivityQueryKeys(serverId: string) {
  return [
    daemonPairingOfferQueryKey(serverId),
    hostStatusQueryKey(serverId),
    inviteEndpointsStatusQueryKey(serverId),
  ];
}
