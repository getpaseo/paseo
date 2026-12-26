import { accessStatusQueryKey } from "@/data/access-status";
import { useHostQuery } from "@/data/host-query";
import { useHostRuntimeSnapshot } from "@/runtime/host-runtime";

/**
 * The host's access status (policy and who is signed in), fetched again when the host reconnects or
 * sends its server info again (see the push router). One query per host: every reader of the policy
 * shares it, and `setPolicy` writes it. The last answer stays while the host is away;
 * `isCurrentConnection` distinguishes an answer from this live connection from an earlier one.
 */
export function useAccessStatus(serverId: string, enabled: boolean) {
  const runtime = useHostRuntimeSnapshot(serverId);
  const isOnline = runtime?.connectionStatus === "online";
  const onlineSince = Date.parse(runtime?.lastOnlineAt ?? "");
  const query = useHostQuery({
    serverId,
    queryKey: accessStatusQueryKey(serverId),
    read: (client) => client.getAccessStatus(),
    enabled,
    dataShape: "value",
    staleTimeMs: 0,
    retry: 1,
  });
  const hasOnlineSince = isOnline && Number.isFinite(onlineSince);
  const isCurrentConnection =
    hasOnlineSince && query.data !== undefined && query.dataUpdatedAt >= onlineSince;
  const currentConnectionError =
    hasOnlineSince && query.error !== null && query.errorUpdatedAt >= onlineSince
      ? query.error
      : null;
  return { ...query, isCurrentConnection, currentConnectionError };
}
