/**
 * Who can connect to a host, and who this connection signed in as. Keyed by connection too: a
 * reconnect can sign in as another account.
 */
export function accessStatusQueryKey(serverId: string, connectionEpoch: number) {
  return [...accessStatusQueryRoot(serverId), connectionEpoch] as const;
}

export function accessStatusQueryRoot(serverId: string) {
  return ["access-status", serverId] as const;
}
