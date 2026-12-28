import { openDatabaseAsync, type SQLiteDatabase } from "expo-sqlite";
import type { ReplicaRowStore } from "./row-store";
import { REPLICA_ROW_STORE_SCHEMA_VERSION } from "./row-store-schema";
import {
  createSqliteReplicaRowStore,
  type ReplicaSqliteConnection,
  type ReplicaSqliteDriver,
  type ReplicaSqliteTransaction,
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

function createTransaction(database: SQLiteDatabase): ReplicaSqliteTransaction {
  return {
    exec: (sql) => database.execAsync(sql),
    run: async (sql, params = []) => {
      await database.runAsync(sql, bind(params));
    },
    all: (sql, params = []) => database.getAllAsync(sql, bind(params)),
  };
}

async function openWalReader(writer: SQLiteDatabase): Promise<SQLiteDatabase | undefined> {
  let reader: SQLiteDatabase | undefined;
  try {
    const result = await writer.getFirstAsync<{ journal_mode: string }>(
      "PRAGMA journal_mode = WAL",
    );
    if (result?.journal_mode.toLowerCase() !== "wal") return undefined;
    reader = await openDatabaseAsync(DATABASE_NAME, { useNewConnection: true });
    await reader.execAsync("PRAGMA query_only = ON");
    return reader;
  } catch {
    await reader?.closeAsync().catch(() => undefined);
    return undefined;
  }
}

function createConnection(
  database: SQLiteDatabase,
  reader?: SQLiteDatabase,
): ReplicaSqliteConnection {
  const syncSource = reader ?? database;
  return {
    ...createTransaction(database),
    allSync: (sql, params = []) => syncSource.getAllSync(sql, bind(params)),
    supportsConcurrentReads: reader !== undefined,
    transaction: (operation) =>
      database.withExclusiveTransactionAsync(async (transaction) => {
        await operation(createTransaction(transaction));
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
    const reader = await openWalReader(writer);
    return createConnection(writer, reader);
  },
};

export function createReplicaRowStore(): ReplicaRowStore {
  return createSqliteReplicaRowStore(expoSqliteDriver, REPLICA_ROW_STORE_SCHEMA_VERSION);
}
