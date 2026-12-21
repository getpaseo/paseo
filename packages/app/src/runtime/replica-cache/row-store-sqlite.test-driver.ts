import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { ReplicaSqliteConnection, ReplicaSqliteDriver, SqliteValue } from "./row-store-sqlite";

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

/** Test driver over Node's built-in SQLite. Rows live in native memory, outside the JS heap. */
export function createNodeSqliteDriver(): NodeSqliteDriver {
  const database = new DatabaseSync(":memory:");

  function connection(): NodeSqliteConnection {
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
      allSync<Row>(sql: string, params: readonly SqliteValue[] = []) {
        return database.prepare(sql).all(...(params as SQLInputValue[])) as Row[];
      },
      async transaction(operation) {
        database.exec("BEGIN IMMEDIATE");
        try {
          await operation(connection());
          database.exec("COMMIT");
        } catch (error) {
          database.exec("ROLLBACK");
          throw error;
        }
      },
    };
  }

  return {
    async open() {
      return connection();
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

  function createConnection(writer: DatabaseSync, reader?: DatabaseSync): NodeSqliteConnection {
    const syncSource = reader ?? writer;
    return {
      async exec(sql) {
        writer.exec(sql);
      },
      async run(sql, params = []) {
        writer.prepare(sql).run(...(params as SQLInputValue[]));
      },
      async all<Row>(sql: string, params: readonly SqliteValue[] = []) {
        return writer.prepare(sql).all(...(params as SQLInputValue[])) as Row[];
      },
      allSync<Row>(sql: string, params: readonly SqliteValue[] = []) {
        return syncSource.prepare(sql).all(...(params as SQLInputValue[])) as Row[];
      },
      supportsConcurrentReads: reader !== undefined,
      async transaction(operation) {
        writer.exec("BEGIN IMMEDIATE");
        try {
          await operation(createConnection(writer));
          writer.exec("COMMIT");
        } catch (error) {
          writer.exec("ROLLBACK");
          throw error;
        }
      },
      async close() {
        if (reader?.isOpen) {
          reader.close();
          handles.delete(reader);
        }
        if (writer.isOpen) {
          writer.close();
          handles.delete(writer);
        }
      },
    };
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
      return createConnection(writer, reader);
    },
  };
}
