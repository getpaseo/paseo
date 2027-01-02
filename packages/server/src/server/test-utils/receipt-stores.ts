import { join } from "node:path";
import { afterEach } from "vitest";

import { accessSchema } from "../access/index.js";
import { connectedHostsSchema } from "../connected-hosts/index.js";
import { creationStoreSchema } from "../creation/index.js";
import { openDaemonDatabase, type DaemonDatabase } from "../database/index.js";
import { MessageReceipts, messageReceiptsSchema } from "../message-receipts/index.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { interceptDatabase, queryPlan, type RecordedQuery } from "./database.js";

const homes = new Map<string, DaemonDatabase>();
const opened: DaemonDatabase[] = [];
const stores: { close(): void }[] = [];
afterEach(() => {
  // Stores first: each one prunes its database on a timer until it is closed. Temporary
  // directories go later, in `onTestFinished`, so Windows never deletes an open database.
  for (const store of stores.splice(0)) store.close();
  homes.clear();
  for (const database of opened.splice(0)) database.close();
});

export function closeAfterTest<Store extends { close(): void }>(store: Store): Store {
  stores.push(store);
  return store;
}

/** A database holding receipt, access and connected host stores, closed after the test. */
export function openTestReceiptDatabase(path = ":memory:"): DaemonDatabase {
  const database = openDaemonDatabase({
    path,
    modules: [creationStoreSchema, messageReceiptsSchema, accessSchema, connectedHostsSchema],
    logger: createTestLogger(),
  });
  opened.push(database);
  return database;
}

/** Instances made for one `paseoHome` share receipts, like a daemon before and after a restart. */
export function createTestMessageReceipts(paseoHome: string): MessageReceipts {
  const database = homes.get(paseoHome) ?? openTestReceiptDatabase();
  homes.set(paseoHome, database);
  return closeAfterTest(
    new MessageReceipts({
      database,
      legacyDirectory: join(paseoHome, "agent-requests"),
      logger: createTestLogger(),
    }),
  );
}

/** The same database, recording every statement a store sends it. */
export function recordQueries(database: DaemonDatabase, queries: RecordedQuery[]): DaemonDatabase {
  const record = (query: RecordedQuery) => void queries.push(query);
  return interceptDatabase(database, { onQuery: record, onWriteStatement: record });
}

/** SQLite's plan for the first recorded `operation` on `table`. */
export function planFor(
  database: DaemonDatabase,
  queries: RecordedQuery[],
  operation: "SELECT" | "DELETE",
  table: string,
): string {
  const onTable = new RegExp(`\\bFROM ${table}\\b`);
  const query = queries.find(({ sql }) => sql.startsWith(operation) && onTable.test(sql));
  if (!query) throw new Error(`No ${operation} on ${table}`);
  return queryPlan(database, query).join("\n");
}
