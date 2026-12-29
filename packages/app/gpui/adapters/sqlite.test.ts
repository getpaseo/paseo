import { describe, expect, test } from "vitest";
import { createSqlite } from "./sqlite-ops";

interface Row {
  key: string;
  value: string;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface FakeEvent {
  sql: string;
  params: string;
}

function createFakeDesktop(options?: {
  initialRows?: Row[];
  onCall?: (sql: string, params: string) => string | undefined;
}) {
  const committed = new Map<string, string>(
    (options?.initialRows ?? []).map((row) => [row.key, row.value]),
  );
  let staged: Map<string, string> | null = null;
  const events: FakeEvent[] = [];

  const snapshot = (source: Map<string, string>): Row[] =>
    Array.from(source, ([key, value]) => ({ key, value }));

  return {
    events,
    getCommittedRows: () => snapshot(committed),
    sqlite(sql: string, params: string): string {
      events.push({ sql, params });
      const override = options?.onCall?.(sql, params);
      if (override !== undefined) {
        return override;
      }

      if (params === "batch") {
        if (sql === "BEGIN IMMEDIATE") {
          if (staged) {
            throw new Error("cannot start a transaction within a transaction");
          }
          staged = new Map(committed);
          return "[]";
        }
        if (sql === "COMMIT") {
          if (!staged) {
            throw new Error("cannot commit - no transaction is active");
          }
          committed.clear();
          for (const [key, value] of staged) {
            committed.set(key, value);
          }
          staged = null;
          return "[]";
        }
        if (sql === "ROLLBACK") {
          if (!staged) {
            throw new Error("cannot rollback - no transaction is active");
          }
          staged = null;
          return "[]";
        }
        throw new Error(`Unexpected batch SQL: ${sql}`);
      }

      const values = JSON.parse(params) as string[];
      if (sql.startsWith("INSERT")) {
        const [key, value] = values;
        const target = staged ?? committed;
        target.set(key, value);
        return "[]";
      }
      if (sql.startsWith("SELECT")) {
        const source = staged ?? committed;
        const rows =
          values.length > 0
            ? snapshot(source).filter((row) => row.key === values[0])
            : snapshot(source);
        return JSON.stringify(rows);
      }

      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
}

const DB_NAME = "paseo-replica-row-store.db";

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

    expect(db.getAllSync("SELECT")).toEqual([
      { key: "a", value: "1" },
      { key: "b", value: "2" },
    ]);
    expect(db.getAllSync("SELECT", ["b"])).toEqual([{ key: "b", value: "2" }]);

    const failingDb = await createSqlite(
      createFakeDesktop({
        onCall: () => {
          throw new Error("native sqlite failure");
        },
      }),
    ).openDatabaseAsync(DB_NAME);
    expect(() => failingDb.getAllSync("SELECT")).toThrow("native sqlite failure");

    const corruptJsonDb = await createSqlite(
      createFakeDesktop({
        onCall: () => "not-valid-json",
      }),
    ).openDatabaseAsync(DB_NAME);
    expect(() => corruptJsonDb.getAllSync("SELECT")).toThrow(SyntaxError);
  });

  test("executes concurrent getAllAsync reads immediately when no write or transaction is active", async () => {
    const desktop = createFakeDesktop({
      initialRows: [{ key: "k", value: "v" }],
    });
    const db = await createSqlite(desktop).openDatabaseAsync(DB_NAME);

    const first = db.getAllAsync("SELECT", ["k"]);
    const second = db.getAllAsync("SELECT");

    expect(desktop.events).toEqual([
      { sql: "SELECT", params: JSON.stringify(["k"]) },
      { sql: "SELECT", params: "[]" },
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
      await tx.runAsync("INSERT", ["k1", "v1"]);
      enteredTx.resolve();
      await releaseTx.promise;
    });

    await enteredTx.promise;
    expect(desktop.getCommittedRows()).toEqual([]);

    const readPromise = db.getAllAsync("SELECT");
    expect(desktop.events.some((event) => event.sql === "SELECT")).toBe(false);

    releaseTx.resolve();
    const [, rows] = await Promise.all([txPromise, readPromise]);

    expect(rows).toEqual([{ key: "k1", value: "v1" }]);
    expect(desktop.events.map((event) => event.sql)).toEqual([
      "BEGIN IMMEDIATE",
      "INSERT",
      "COMMIT",
      "SELECT",
    ]);
  });

  test("does not observe staged rows when an exclusive transaction rolls back", async () => {
    const desktop = createFakeDesktop();
    const db = await createSqlite(desktop).openDatabaseAsync(DB_NAME);
    const enteredTx = createDeferred();
    const releaseTx = createDeferred();

    const txPromise = db.withExclusiveTransactionAsync(async (tx) => {
      await tx.runAsync("INSERT", ["k1", "v1"]);
      enteredTx.resolve();
      await releaseTx.promise;
      throw new Error("abort tx");
    });

    await enteredTx.promise;
    const readPromise = db.getAllAsync("SELECT");
    expect(desktop.events.some((event) => event.sql === "SELECT")).toBe(false);

    releaseTx.resolve();
    await expect(txPromise).rejects.toThrow("abort tx");
    await expect(readPromise).resolves.toEqual([]);
    expect(desktop.events.map((event) => event.sql)).toEqual([
      "BEGIN IMMEDIATE",
      "INSERT",
      "ROLLBACK",
      "SELECT",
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
      await tx.runAsync("INSERT", ["k1", "v1"]);
      enteredFirstTx.resolve();
      await releaseFirstTx.promise;
    });

    await enteredFirstTx.promise;

    const readBetween = db.getAllAsync("SELECT");
    const secondTx = db.withExclusiveTransactionAsync(async (tx) => {
      await tx.runAsync("INSERT", ["k2", "v2"]);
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
      "INSERT",
      "COMMIT",
      "SELECT",
      "BEGIN IMMEDIATE",
      "INSERT",
      "COMMIT",
    ]);
  });

  test("waits for queued standalone writes and recovers after a write error", async () => {
    let shouldFail = true;
    const desktop = createFakeDesktop({
      onCall: (sql) => {
        if (sql === "INSERT" && shouldFail) {
          shouldFail = false;
          throw new Error("write failed");
        }
        return undefined;
      },
    });
    const db = await createSqlite(desktop).openDatabaseAsync(DB_NAME);

    const failedWrite = db.runAsync("INSERT", ["bad", "row"]);
    const readAfterFail = db.getAllAsync("SELECT");
    await expect(failedWrite).rejects.toThrow("write failed");
    await expect(readAfterFail).resolves.toEqual([]);

    const goodWrite = db.runAsync("INSERT", ["k1", "v1"]);
    const readAfterWrite = db.getAllAsync("SELECT");
    await goodWrite;
    await expect(readAfterWrite).resolves.toEqual([{ key: "k1", value: "v1" }]);

    expect(desktop.events.map((event) => event.sql)).toEqual([
      "INSERT",
      "SELECT",
      "INSERT",
      "SELECT",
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
    const readPromise = db.getAllAsync("SELECT");

    await expect(txPromise).rejects.toThrow("database is locked");
    await expect(readPromise).resolves.toEqual([{ key: "k", value: "v" }]);
    expect(desktop.events.map((event) => event.sql)).toEqual(["BEGIN IMMEDIATE", "SELECT"]);
  });
});
