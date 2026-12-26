/**
 * Who can connect to a host, and who this connection signed in as. A reconnect can sign in as
 * another account, so the query is stale at once and is read again when the host comes back.
 */
export function accessStatusQueryKey(serverId: string) {
  return ["access-status", serverId] as const;
}
