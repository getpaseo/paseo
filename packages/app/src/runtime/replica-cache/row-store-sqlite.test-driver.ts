import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { createDeferred } from "@/test-utils/deferred";
import type {
  ReplicaSqliteConnection,
  ReplicaSqliteDriver,
  ReplicaSqliteTransaction,
  SqliteValue,
} from "./row-store-sqlite";

export interface NodeSqliteConnection extends ReplicaSqliteConnection {
  allSync<Row>(sql: string, params?: readonly SqliteValue[]): Row[];
}

export interface NodeSqliteDriver extends ReplicaSqliteDriver {
  open(): Promise<NodeSqliteConnection>;
}

export interface WalNodeSqliteDriver extends NodeSqliteDriver {
  readonly filePath: string;
  dispose(): void;
}

export interface TransactionHoldGate {
  readonly driver: NodeSqliteDriver;
  holdNextTransaction(): { entered: Promise<void>; release: () => void };
}

export interface SyncReadCounter {
  readonly driver: NodeSqliteDriver;
  count(): number;
}

export function wrapSqliteDriver(
  base: NodeSqliteDriver,
  wrapConnection: (connection: NodeSqliteConnection) => ReplicaSqliteConnection,
): ReplicaSqliteDriver {
  return {
    async open() {
      return wrapConnection(await base.open());
    },
  };
}

/** Counts synchronous SQLite reads executed through `allSync`. */
export function createSyncReadCountingDriver(base: NodeSqliteDriver): SyncReadCounter {
  let calls = 0;
  return {
    driver: {
      async open() {
        const connection = await base.open();
        return {
          ...connection,
          allSync(sql, params) {
            calls += 1;
            return connection.allSync(sql, params);
          },
        };
      },
    },
    count() {
      return calls;
    },
  };
}

/** Wraps a driver so a caller can pause the next transaction right after its work, before commit. */
export function createTransactionHoldDriver(base: NodeSqliteDriver): TransactionHoldGate {
  let activeHold: {
    entered: ReturnType<typeof createDeferred<void>>;
    release: ReturnType<typeof createDeferred<void>>;
  } | null = null;
  return {
    driver: {
      async open() {
        const connection = await base.open();
        const transaction: NodeSqliteConnection["transaction"] = (operation) => {
          const runHeld: typeof operation = async (tx) => {
            await operation(tx);
            if (!activeHold) return;
            const hold = activeHold;
            activeHold = null;
            hold.entered.resolve();
            await hold.release.promise;
          };
          return connection.transaction(runHeld);
        };
        return { ...connection, transaction };
      },
    },
    holdNextTransaction() {
      const hold = { entered: createDeferred<void>(), release: createDeferred<void>() };
      activeHold = hold;
      return {
        entered: hold.entered.promise,
        release: () => hold.release.resolve(),
      };
    },
  };
}

function createNodeSqliteTransaction(database: DatabaseSync): ReplicaSqliteTransaction {
  return {
    async exec(sql) {
      database.exec(sql);
    },
    async run(sql, params = []) {
      database.prepare(sql).run(...(params as SQLInputValue[]));
    },
    async all<Row>(sql: string, params: readonly SqliteValue[] = []) {
      return database.prepare(sql).all(...(params as SQLInputValue[])) as Row[];
    },
  };
}

function createNodeSqliteConnection(
  writer: DatabaseSync,
  reader?: DatabaseSync,
  onClose?: () => void,
): NodeSqliteConnection {
  const syncSource = reader ?? writer;
  return {
    ...createNodeSqliteTransaction(writer),
    allSync<Row>(sql: string, params: readonly SqliteValue[] = []) {
      return syncSource.prepare(sql).all(...(params as SQLInputValue[])) as Row[];
    },
    supportsConcurrentReads: reader !== undefined,
    async transaction(operation) {
      writer.exec("BEGIN IMMEDIATE");
      try {
        await operation(createNodeSqliteTransaction(writer));
        writer.exec("COMMIT");
      } catch (error) {
        writer.exec("ROLLBACK");
        throw error;
      }
    },
    async close() {
      if (reader?.isOpen) reader.close();
      if (writer.isOpen) writer.close();
      onClose?.();
    },
  };
}

/** Test driver over Node's built-in SQLite. Rows live in native memory, outside the JS heap. */
export function createNodeSqliteDriver(): NodeSqliteDriver {
  const database = new DatabaseSync(":memory:");
  return {
    async open() {
      return createNodeSqliteConnection(database);
    },
  };
}

/**
 * File-backed SQLite driver configured like native: WAL journal mode with a separate read-only
 * connection for synchronous reads alongside in-flight write transactions.
 */
export function createWalNodeSqliteDriver(): WalNodeSqliteDriver {
  const dir = mkdtempSync(join(tmpdir(), "paseo-replica-wal-"));
  const filePath = join(dir, "replica.db");
  const handles = new Set<DatabaseSync>();

  function dispose(): void {
    for (const handle of handles) {
      if (handle.isOpen) handle.close();
    }
    handles.clear();
    rmSync(dir, { recursive: true, force: true });
  }

  return {
    filePath,
    dispose,
    async open() {
      const writer = new DatabaseSync(filePath);
      handles.add(writer);
      const mode = writer.prepare("PRAGMA journal_mode = WAL").get() as { journal_mode?: string };
      let reader: DatabaseSync | undefined;
      if (mode.journal_mode?.toLowerCase() === "wal") {
        reader = new DatabaseSync(filePath, { readOnly: true });
        handles.add(reader);
      }
      return createNodeSqliteConnection(writer, reader, () => {
        if (reader) handles.delete(reader);
        handles.delete(writer);
      });
    },
  };
}
