import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, describe, expect, test } from "vitest";
import { createDeferred } from "../../src/test-utils/deferred";
import { createSqlite } from "./sqlite-ops";

interface Row {
  key: string;
  value: string;
}

interface FakeEvent {
  sql: string;
  params: string;
}

const DB_NAME = "paseo-replica-row-store.db";
const INSERT_SQL = "INSERT INTO rows (key, value) VALUES (?, ?)";
const SELECT_ALL_SQL = "SELECT key, value FROM rows ORDER BY key";
const SELECT_KEY_SQL = "SELECT key, value FROM rows WHERE key = ? ORDER BY key";

const openDatabases: DatabaseSync[] = [];

afterEach(() => {
  while (openDatabases.length > 0) {
    const database = openDatabases.pop();
    if (database?.isOpen) {
      database.close();
    }
  }
});

function createFakeDesktop(options?: {
  initialRows?: Row[];
  onCall?: (sql: string, params: string) => string | undefined;
}) {
  const database = new DatabaseSync(":memory:");
  openDatabases.push(database);
  database.exec("CREATE TABLE rows (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  for (const row of options?.initialRows ?? []) {
    database.prepare(INSERT_SQL).run(row.key, row.value);
  }

  const events: FakeEvent[] = [];

  return {
    events,
    isTransactionActive: () => database.isTransaction,
    sqlite(sql: string, params: string): string {
      events.push({ sql, params });
      const override = options?.onCall?.(sql, params);
      if (override !== undefined) {
        return override;
      }

      if (params === "batch") {
        database.exec(sql);
        return "[]";
      }

      const values = JSON.parse(params) as SQLInputValue[];
      const statement = database.prepare(sql);
      if (statement.columns().length > 0) {
        return JSON.stringify(statement.all(...values));
      }
      statement.run(...values);
      return "[]";
    },
  };
}

describe("GPUI sqlite adapter", () => {
  test("rejects unknown database names", async () => {
    const { openDatabaseAsync } = createSqlite(createFakeDesktop());
    await expect(openDatabaseAsync("other.db")).rejects.toThrow("Unknown GPUI database: other.db");
  });

  test("getAllSync returns parsed rows directly and propagates native and JSON errors", async () => {
    const desktop = createFakeDesktop({
      initialRows: [
        { key: "a", value: "1" },
        { key: "b", value: "2" },
      ],
    });
    const db = await createSqlite(desktop).openDatabaseAsync(DB_NAME);

    expect(db.getAllSync(SELECT_ALL_SQL)).toEqual([
      { key: "a", value: "1" },
      { key: "b", value: "2" },
    ]);
    expect(db.getAllSync(SELECT_KEY_SQL, ["b"])).toEqual([{ key: "b", value: "2" }]);

    const failingDb = await createSqlite(
      createFakeDesktop({
        onCall: () => {
          throw new Error("native sqlite failure");
        },
      }),
    ).openDatabaseAsync(DB_NAME);
    expect(() => failingDb.getAllSync(SELECT_ALL_SQL)).toThrow("native sqlite failure");

    const corruptJsonDb = await createSqlite(
      createFakeDesktop({
        onCall: () => "not-valid-json",
      }),
    ).openDatabaseAsync(DB_NAME);
    expect(() => corruptJsonDb.getAllSync(SELECT_ALL_SQL)).toThrow(SyntaxError);
  });

  test("executes concurrent getAllAsync reads immediately when no write or transaction is active", async () => {
    const desktop = createFakeDesktop({
      initialRows: [{ key: "k", value: "v" }],
    });
    const db = await createSqlite(desktop).openDatabaseAsync(DB_NAME);

    const first = db.getAllAsync(SELECT_KEY_SQL, ["k"]);
    const second = db.getAllAsync(SELECT_ALL_SQL);

    expect(desktop.events).toEqual([
      { sql: SELECT_KEY_SQL, params: JSON.stringify(["k"]) },
      { sql: SELECT_ALL_SQL, params: "[]" },
    ]);

    await expect(first).resolves.toEqual([{ key: "k", value: "v" }]);
    await expect(second).resolves.toEqual([{ key: "k", value: "v" }]);
  });

  test("queues getAllAsync strictly after an active exclusive transaction commits", async () => {
    const desktop = createFakeDesktop();
    const db = await createSqlite(desktop).openDatabaseAsync(DB_NAME);
    const enteredTx = createDeferred();
    const releaseTx = createDeferred();

    const txPromise = db.withExclusiveTransactionAsync(async (tx) => {
      await tx.runAsync(INSERT_SQL, ["k1", "v1"]);
      enteredTx.resolve();
      await releaseTx.promise;
    });

    await enteredTx.promise;
    expect(desktop.isTransactionActive()).toBe(true);

    const readPromise = db.getAllAsync(SELECT_ALL_SQL);
    expect(desktop.events.some((event) => event.sql === SELECT_ALL_SQL)).toBe(false);

    releaseTx.resolve();
    const [, rows] = await Promise.all([txPromise, readPromise]);

    expect(desktop.isTransactionActive()).toBe(false);
    expect(rows).toEqual([{ key: "k1", value: "v1" }]);
    expect(desktop.events.map((event) => event.sql)).toEqual([
      "BEGIN IMMEDIATE",
      INSERT_SQL,
      "COMMIT",
      SELECT_ALL_SQL,
    ]);
  });

  test("does not observe staged rows when an exclusive transaction rolls back", async () => {
    const desktop = createFakeDesktop();
    const db = await createSqlite(desktop).openDatabaseAsync(DB_NAME);
    const enteredTx = createDeferred();
    const releaseTx = createDeferred();

    const txPromise = db.withExclusiveTransactionAsync(async (tx) => {
      await tx.runAsync(INSERT_SQL, ["k1", "v1"]);
      enteredTx.resolve();
      await releaseTx.promise;
      throw new Error("abort tx");
    });

    await enteredTx.promise;
    expect(desktop.isTransactionActive()).toBe(true);

    const readPromise = db.getAllAsync(SELECT_ALL_SQL);
    expect(desktop.events.some((event) => event.sql === SELECT_ALL_SQL)).toBe(false);

    releaseTx.resolve();
    await expect(txPromise).rejects.toThrow("abort tx");
    await expect(readPromise).resolves.toEqual([]);
    expect(desktop.isTransactionActive()).toBe(false);
    expect(desktop.events.map((event) => event.sql)).toEqual([
      "BEGIN IMMEDIATE",
      INSERT_SQL,
      "ROLLBACK",
      SELECT_ALL_SQL,
    ]);
  });

  test("runs a queued read after the preceding transaction without starving behind a later transaction", async () => {
    const desktop = createFakeDesktop();
    const db = await createSqlite(desktop).openDatabaseAsync(DB_NAME);
    const enteredFirstTx = createDeferred();
    const releaseFirstTx = createDeferred();
    const enteredSecondTx = createDeferred();
    const releaseSecondTx = createDeferred();

    const firstTx = db.withExclusiveTransactionAsync(async (tx) => {
      await tx.runAsync(INSERT_SQL, ["k1", "v1"]);
      enteredFirstTx.resolve();
      await releaseFirstTx.promise;
    });

    await enteredFirstTx.promise;

    const readBetween = db.getAllAsync(SELECT_ALL_SQL);
    const secondTx = db.withExclusiveTransactionAsync(async (tx) => {
      await tx.runAsync(INSERT_SQL, ["k2", "v2"]);
      enteredSecondTx.resolve();
      await releaseSecondTx.promise;
    });

    releaseFirstTx.resolve();
    await firstTx;

    await expect(readBetween).resolves.toEqual([{ key: "k1", value: "v1" }]);
    await enteredSecondTx.promise;
    releaseSecondTx.resolve();
    await secondTx;

    expect(desktop.events.map((event) => event.sql)).toEqual([
      "BEGIN IMMEDIATE",
      INSERT_SQL,
      "COMMIT",
      SELECT_ALL_SQL,
      "BEGIN IMMEDIATE",
      INSERT_SQL,
      "COMMIT",
    ]);
  });

  test("waits for queued standalone writes and recovers after a write error", async () => {
    let shouldFail = true;
    const desktop = createFakeDesktop({
      onCall: (sql) => {
        if (sql === INSERT_SQL && shouldFail) {
          shouldFail = false;
          throw new Error("write failed");
        }
        return undefined;
      },
    });
    const db = await createSqlite(desktop).openDatabaseAsync(DB_NAME);

    const failedWrite = db.runAsync(INSERT_SQL, ["bad", "row"]);
    const readAfterFail = db.getAllAsync(SELECT_ALL_SQL);
    await expect(failedWrite).rejects.toThrow("write failed");
    await expect(readAfterFail).resolves.toEqual([]);

    const goodWrite = db.runAsync(INSERT_SQL, ["k1", "v1"]);
    const readAfterWrite = db.getAllAsync(SELECT_ALL_SQL);
    await goodWrite;
    await expect(readAfterWrite).resolves.toEqual([{ key: "k1", value: "v1" }]);

    expect(desktop.events.map((event) => event.sql)).toEqual([
      INSERT_SQL,
      SELECT_ALL_SQL,
      INSERT_SQL,
      SELECT_ALL_SQL,
    ]);
  });

  test("skips ROLLBACK and releases readers if BEGIN IMMEDIATE fails", async () => {
    let failBegin = true;
    const desktop = createFakeDesktop({
      initialRows: [{ key: "k", value: "v" }],
      onCall: (sql) => {
        if (sql === "BEGIN IMMEDIATE" && failBegin) {
          failBegin = false;
          throw new Error("database is locked");
        }
        return undefined;
      },
    });
    const db = await createSqlite(desktop).openDatabaseAsync(DB_NAME);

    const txPromise = db.withExclusiveTransactionAsync(async () => {
      throw new Error("should not run");
    });
    const readPromise = db.getAllAsync(SELECT_ALL_SQL);

    await expect(txPromise).rejects.toThrow("database is locked");
    await expect(readPromise).resolves.toEqual([{ key: "k", value: "v" }]);
    expect(desktop.events.map((event) => event.sql)).toEqual(["BEGIN IMMEDIATE", SELECT_ALL_SQL]);
  });
});
