import { ReplicaCache } from ".";
import { REPLICA_ROW_STORE_SCHEMA_VERSION } from "./row-store-schema";
import { createSqliteReplicaRowStore } from "./row-store-sqlite";
import { createNodeSqliteDriver } from "./row-store-sqlite.test-driver";

export interface TestDevice {
  /** The app's cache after a cold start: a new instance over whatever earlier launches saved. */
  launch(): ReplicaCache;
}

/** One device that knows this host, with a real database that outlives each launch. */
export function createTestDevice(serverId: string): TestDevice {
  const driver = createNodeSqliteDriver();
  return {
    launch() {
      const cache = new ReplicaCache(
        createSqliteReplicaRowStore(driver, REPLICA_ROW_STORE_SCHEMA_VERSION),
        { clearLegacyCache: async () => undefined },
      );
      cache.setHosts([serverId]);
      return cache;
    },
  };
}
