import { accessStatusQueryKey } from "@/data/access-status";
import { useHostQuery } from "@/data/host-query";

/**
 * The host's access status (policy and who is signed in), fetched again when the host reconnects or
 * sends its server info again (see the push router). One query per host: every reader of the policy
 * shares it, and `setPolicy` writes it. The last answer stays while the host is away.
 */
export function useAccessStatus(serverId: string, enabled: boolean) {
  return useHostQuery({
    serverId,
    queryKey: accessStatusQueryKey(serverId),
    read: (client) => client.getAccessStatus(),
    enabled,
    dataShape: "value",
    staleTimeMs: 0,
    retry: 1,
  });
}
