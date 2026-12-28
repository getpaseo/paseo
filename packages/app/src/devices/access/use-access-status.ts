import type { AccessStatusGetResponse } from "@getpaseo/client";
import type { QueryClient } from "@tanstack/react-query";
import { accessStatusQueryKey } from "@/data/access-status";
import { useHostQuery } from "@/data/host-query";
import { useHostRuntimeSnapshot, useHostRuntimeStore } from "@/runtime/host-runtime";

type AccessStatusResult = AccessStatusGetResponse["payload"];

interface CachedAccessStatus {
  status: AccessStatusResult;
  /** The host runtime `connectionEpoch` on which `getAccessStatus` answered. */
  connectionEpoch: number;
}

class AccessStatusReadError extends Error {
  readonly originalError: Error;
  readonly connectionEpoch: number;

  constructor(cause: unknown, connectionEpoch: number) {
    const originalError = cause instanceof Error ? cause : new Error(String(cause));
    super(originalError.message);
    this.name = "AccessStatusReadError";
    this.originalError = originalError;
    this.connectionEpoch = connectionEpoch;
  }
}

/**
 * Updates only the cached policy after a successful `setAccessPolicy` call on `connectionEpoch`.
 * Never touches a cache entry from a different connection epoch, so a policy-only write can never
 * mix a new connection's policy with a previous connection's `currentAccount` or forge freshness.
 */
export function updateCachedAccessPolicy(
  queryClient: QueryClient,
  serverId: string,
  policy: AccessStatusResult["policy"],
  connectionEpoch: number,
): void {
  const key = accessStatusQueryKey(serverId);
  const previous = queryClient.getQueryData<CachedAccessStatus>(key);
  if (!previous || previous.connectionEpoch !== connectionEpoch) {
    return;
  }
  queryClient.setQueryData<CachedAccessStatus>(key, {
    ...previous,
    status: { ...previous.status, policy },
  });
}

/**
 * The host's access status (policy and who is signed in), fetched again when the host reconnects or
 * sends its server info again (see the push router). One query per host: every reader of the policy
 * shares it, and `setPolicy` updates the cached policy for the matching connection epoch. The last
 * answer stays while the host is away; `isCurrentConnection` and `currentConnectionError` check the
 * connection epoch that produced the `getAccessStatus` read rather than mutable cache timestamps.
 */
export function useAccessStatus(serverId: string, enabled: boolean) {
  const hostRuntime = useHostRuntimeStore();
  const runtime = useHostRuntimeSnapshot(serverId);
  const isOnline = runtime?.connectionStatus === "online";
  const currentEpoch = runtime?.connectionEpoch ?? 0;
  const query = useHostQuery<CachedAccessStatus, Error>({
    serverId,
    queryKey: accessStatusQueryKey(serverId),
    read: async (client) => {
      const connectionEpoch = hostRuntime.getSnapshot(serverId)?.connectionEpoch ?? 0;
      try {
        const status = await client.getAccessStatus();
        return { status, connectionEpoch };
      } catch (cause) {
        throw new AccessStatusReadError(cause, connectionEpoch);
      }
    },
    enabled,
    dataShape: "value",
    staleTimeMs: 0,
    retry: 1,
  });
  const entry = query.data;
  const data = entry?.status;
  const rawError = query.error;
  const error = rawError instanceof AccessStatusReadError ? rawError.originalError : rawError;
  const isCurrentConnection =
    isOnline && currentEpoch > 0 && entry !== undefined && entry.connectionEpoch === currentEpoch;
  const currentConnectionError =
    isOnline &&
    currentEpoch > 0 &&
    rawError instanceof AccessStatusReadError &&
    rawError.connectionEpoch === currentEpoch
      ? rawError.originalError
      : null;
  return { ...query, data, error, isCurrentConnection, currentConnectionError };
}
