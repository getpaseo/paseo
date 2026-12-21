import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { ReplicaSqliteConnection, ReplicaSqliteDriver, SqliteValue } from "./row-store-sqlite";

export interface NodeSqliteConnection extends ReplicaSqliteConnection {
  allSync<Row>(sql: string, params?: readonly SqliteValue[]): Row[];
}

export interface NodeSqliteDriver extends ReplicaSqliteDriver {
  open(): Promise<NodeSqliteConnection>;
}

export function createDeferred<Value = void>() {
  let resolve!: (value: Value | PromiseLike<Value>) => void;
  const promise = new Promise<Value>((res) => {
    resolve = res;
  });
  return { promise, resolve };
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
