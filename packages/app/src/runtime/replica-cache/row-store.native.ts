import { openDatabaseAsync, type SQLiteDatabase } from "expo-sqlite";
import type { ReplicaRowStore } from "./row-store";
import { REPLICA_ROW_STORE_SCHEMA_VERSION } from "./row-store-schema";
import {
  createSqliteReplicaRowStore,
  type ReplicaSqliteConnection,
  type ReplicaSqliteDriver,
  type SqliteValue,
} from "./row-store-sqlite";

export type {
  ReplicaHostIndex,
  ReplicaRow,
  ReplicaRowChanges,
  ReplicaRowKey,
  ReplicaRowKind,
  ReplicaRowSize,
  ReplicaRowStore,
} from "./row-store";
export { REPLICA_ROW_STORE_SCHEMA_VERSION, REPLICA_SINGLETON_ROW_ID } from "./row-store-schema";

const DATABASE_NAME = "paseo-replica-row-store.db";

function bind(params: readonly SqliteValue[]): SqliteValue[] {
  return [...params];
}

async function enableWalMode(database: SQLiteDatabase): Promise<boolean> {
  const result = await database.getFirstAsync<{ journal_mode: string }>(
    "PRAGMA journal_mode = WAL",
  );
  return result?.journal_mode.toLowerCase() === "wal";
}

function createConnection(
  database: SQLiteDatabase,
  reader?: SQLiteDatabase,
): ReplicaSqliteConnection {
  const syncSource = reader ?? database;
  return {
    exec: (sql) => database.execAsync(sql),
    run: async (sql, params = []) => {
      await database.runAsync(sql, bind(params));
    },
    all: (sql, params = []) => database.getAllAsync(sql, bind(params)),
    allSync: (sql, params = []) => syncSource.getAllSync(sql, bind(params)),
    supportsConcurrentReads: reader !== undefined,
    transaction: (operation) =>
      database.withExclusiveTransactionAsync(async (transaction) => {
        await operation(createConnection(transaction));
      }),
    close: async () => {
      const results = await Promise.allSettled([
        ...(reader ? [reader.closeAsync()] : []),
        database.closeAsync(),
      ]);
      const rejected = results.find((result) => result.status === "rejected");
      if (rejected) throw rejected.reason;
    },
  };
}

const expoSqliteDriver: ReplicaSqliteDriver = {
  async open() {
    const writer = await openDatabaseAsync(DATABASE_NAME);
    let reader: SQLiteDatabase | undefined;
    try {
      const walEnabled = await enableWalMode(writer);
      if (walEnabled) {
        reader = await openDatabaseAsync(DATABASE_NAME, { useNewConnection: true });
        await reader.execAsync("PRAGMA query_only = ON");
      }
      return createConnection(writer, reader);
    } catch (error) {
      await Promise.allSettled([...(reader ? [reader.closeAsync()] : []), writer.closeAsync()]);
      throw error;
    }
  },
};

export function createReplicaRowStore(): ReplicaRowStore {
  return createSqliteReplicaRowStore(expoSqliteDriver, REPLICA_ROW_STORE_SCHEMA_VERSION);
}
