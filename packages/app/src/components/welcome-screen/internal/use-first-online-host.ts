import { useCallback, useSyncExternalStore } from "react";
import { getHostRuntimeStore, isHostRuntimeConnected, useHosts } from "@/runtime/host-runtime";

/** The connected host that came online first, or null while none is connected. */
export function useFirstOnlineHost(): string | null {
  const runtime = getHostRuntimeStore();
  const hosts = useHosts();
  const readFirstOnline = useCallback(() => {
    let firstOnlineServerId: string | null = null;
    let firstOnlineAt: string | null = null;
    for (const { serverId } of hosts) {
      const snapshot = runtime.getSnapshot(serverId);
      const lastOnlineAt = snapshot?.lastOnlineAt ?? null;
      if (!isHostRuntimeConnected(snapshot) || !lastOnlineAt) {
        continue;
      }
      if (!firstOnlineAt || lastOnlineAt < firstOnlineAt) {
        firstOnlineAt = lastOnlineAt;
        firstOnlineServerId = serverId;
      }
    }
    return firstOnlineServerId;
  }, [hosts, runtime]);
  const subscribe = useCallback(
    (onStoreChange: () => void) => runtime.subscribeAll(onStoreChange),
    [runtime],
  );
  return useSyncExternalStore(subscribe, readFirstOnline, readFirstOnline);
}
