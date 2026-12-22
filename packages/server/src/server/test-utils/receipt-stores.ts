import { join } from "node:path";
import { afterEach } from "vitest";

import { creationStoreSchema } from "../creation/index.js";
import { openDaemonDatabase, type DaemonDatabase, type ReadSql } from "../database/index.js";
import { MessageReceipts, messageReceiptsSchema } from "../message-receipts/index.js";
import { createTestLogger } from "../../test-utils/test-logger.js";

const homes = new Map<string, DaemonDatabase>();
const opened: DaemonDatabase[] = [];
afterEach(() => {
  homes.clear();
  for (const database of opened.splice(0)) database.close();
});

/** A database holding both receipt stores, closed after the test. */
export function openTestReceiptDatabase(path = ":memory:"): DaemonDatabase {
  const database = openDaemonDatabase({
    path,
    modules: [creationStoreSchema, messageReceiptsSchema],
    logger: createTestLogger(),
  });
  opened.push(database);
  return database;
}

/** Instances made for one `paseoHome` share receipts, like a daemon before and after a restart. */
export function createTestMessageReceipts(paseoHome: string): MessageReceipts {
  const database = homes.get(paseoHome) ?? openTestReceiptDatabase();
  homes.set(paseoHome, database);
  return new MessageReceipts({
    database,
    legacyDirectory: join(paseoHome, "agent-requests"),
    logger: createTestLogger(),
  });
}

/** The same database, recording every statement a store sends it. */
export function recordStatements(database: DaemonDatabase, statements: string[]): DaemonDatabase {
  function record<T extends ReadSql>(sql: T): T {
    return new Proxy(sql, {
      get: (target, property) => {
        const method = Reflect.get(target, property) as (...args: unknown[]) => unknown;
        return (query: string, ...params: unknown[]) => {
          statements.push(query);
          return method(query, ...params);
        };
      },
    });
  }
  return {
    write: (fn) => database.write((sql) => fn(record(sql))),
    read: (fn) => database.read((sql) => fn(record(sql))),
    close: () => database.close(),
  };
}

/** SQLite's plan for the first recorded statement starting with `start`. */
export function queryPlan(database: DaemonDatabase, statements: string[], start: string): string {
  const statement = statements.find((candidate) => candidate.startsWith(start));
  if (!statement) throw new Error(`No statement starting with: ${start}`);
  return database.read((sql) =>
    sql
      .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${statement}`)
      .map((row) => row.detail)
      .join("\n"),
  );
}
