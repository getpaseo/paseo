import { ReplicaCache } from ".";
import { createIndexedDbReplicaRowStore } from "./row-store.web";

const noLegacyCleanup = { clearLegacyCache: async () => undefined };

export function openBrowserReplicaCache(
  databaseName: string,
  serverId: string,
  options: { maxBytes?: number } = {},
): ReplicaCache {
  const store = createIndexedDbReplicaRowStore({ databaseName, schemaVersion: 1 });
  const cache = new ReplicaCache(store, {
    ...noLegacyCleanup,
    ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
  });
  cache.setHosts([serverId]);
  return cache;
}
