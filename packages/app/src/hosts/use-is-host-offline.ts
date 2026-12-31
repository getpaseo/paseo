import { useHostRuntimeSnapshot } from "@/runtime/host-runtime";

/**
 * Nothing on the host answers. Its first connection attempt may still succeed, so the host is not
 * offline until that ends; later attempts are retries, and the host stays offline through them.
 */
export function useIsHostOffline(serverId: string): boolean {
  const snapshot = useHostRuntimeSnapshot(serverId);
  return snapshot?.hasEverSettledConnection === true && snapshot.connectionStatus !== "online";
}
