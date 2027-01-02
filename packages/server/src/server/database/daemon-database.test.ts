import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import {
  DatabaseClosedError,
  DatabaseOpenError,
  DatabaseSchemaTooNewError,
  openDaemonDatabase,
  type DaemonDatabase,
  type ReadSql,
  type SchemaModule,
  type WriteSql,
} from "./index.js";
import { SqliteDaemonDatabase } from "./internal/daemon-database.js";
import { WalCheckpointer } from "./internal/wal-checkpointer.js";

let directory: string;
let databasePath: string;
const opened: DaemonDatabase[] = [];

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "paseo-database-"));
  databasePath = path.join(directory, "paseo.db");
});

afterEach(() => {
  for (const database of opened.splice(0)) database.close();
  // Windows keeps a SQLite file locked for a moment after the WAL checkpointer thread closes it.
  rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function open(modules: readonly SchemaModule[]): DaemonDatabase {
  const database = openDaemonDatabase({ path: databasePath, modules, logger: createTestLogger() });
  opened.push(database);
  return database;
}

function reopen(database: DaemonDatabase, modules: readonly SchemaModule[]): DaemonDatabase {
  database.close();
  return open(modules);
}

const notes: SchemaModule = {
  name: "notes",
  migrations: [
    {
      up: (sql) =>
        sql.exec("CREATE TABLE notes_items (id INTEGER PRIMARY KEY, text TEXT NOT NULL)"),
    },
  ],
};

function count(database: DaemonDatabase, table: string): number {
  return database.read((sql) => sql.get<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)!.n);
}

function tableNames(database: DaemonDatabase): string[] {
  return database.read((sql) =>
    sql
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .map((row) => row.name),
  );
}

function versions(database: DaemonDatabase) {
  return database.read((sql) =>
    sql.all<{ module: string; version: number; min_reader_version: number }>(
      "SELECT module, version, min_reader_version FROM schema_versions ORDER BY module",
    ),
  );
}

describe("opening the daemon database", () => {
  it("creates the file in WAL mode with production PRAGMAs and incremental auto_vacuum", () => {
    const database = open([notes]);
    expect(
      database.read((sql) => ({
        journal: sql.get<{ journal_mode: string }>("PRAGMA journal_mode")!.journal_mode,
        foreignKeys: sql.get<{ foreign_keys: number }>("PRAGMA foreign_keys")!.foreign_keys,
        synchronous: sql.get<{ synchronous: number }>("PRAGMA synchronous")!.synchronous,
        checkpointFullfsync: sql.get<{ checkpoint_fullfsync: number }>(
          "PRAGMA checkpoint_fullfsync",
        )!.checkpoint_fullfsync,
        tempStore: sql.get<{ temp_store: number }>("PRAGMA temp_store")!.temp_store,
        busyTimeout: sql.get<{ timeout: number }>("PRAGMA busy_timeout")!.timeout,
        autoVacuum: sql.get<{ auto_vacuum: number }>("PRAGMA auto_vacuum")!.auto_vacuum,
        walAutocheckpoint: sql.get<{ wal_autocheckpoint: number }>("PRAGMA wal_autocheckpoint")!
          .wal_autocheckpoint,
      })),
    ).toEqual({
      journal: "wal",
      foreignKeys: 1,
      synchronous: 1,
      checkpointFullfsync: 1,
      tempStore: 2,
      busyTimeout: 5000,
      autoVacuum: 2,
      walAutocheckpoint: 10_000,
    });
    expect(versions(database)).toEqual([{ module: "notes", version: 1, min_reader_version: 1 }]);
    const reopened = reopen(database, [notes]);
    expect(
      reopened.read((sql) => sql.get<{ auto_vacuum: number }>("PRAGMA auto_vacuum")!.auto_vacuum),
    ).toBe(2);
  });

  it("opens an existing auto_vacuum = NONE database without forcing a full vacuum", () => {
    const existing = new DatabaseSync(databasePath);
    try {
      existing.exec("CREATE TABLE legacy_items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)");
      existing.prepare("INSERT INTO legacy_items (label) VALUES (?)").run("preserved");
      expect(existing.prepare("PRAGMA auto_vacuum").get()).toEqual({ auto_vacuum: 0 });
    } finally {
      existing.close();
    }

    const database = open([notes]);
    expect(
      database.read((sql) => ({
        autoVacuum: sql.get<{ auto_vacuum: number }>("PRAGMA auto_vacuum")!.auto_vacuum,
        legacy: sql.all<{ label: string }>("SELECT label FROM legacy_items"),
      })),
    ).toEqual({
      autoVacuum: 0,
      legacy: [{ label: "preserved" }],
    });
  });

  it("keeps committed rows across a reopen and runs no migration twice", () => {
    let database = open([notes]);
    database.write((sql) => sql.run("INSERT INTO notes_items (text) VALUES (?)", "kept"));
    database = reopen(database, [notes]);
    expect(database.read((sql) => sql.all("SELECT text FROM notes_items"))).toEqual([
      { text: "kept" },
    ]);
    expect(versions(database)).toEqual([{ module: "notes", version: 1, min_reader_version: 1 }]);
  });

  it("runs only the pending migrations of a module that gained some", () => {
    let database = open([notes]);
    database.write((sql) => sql.run("INSERT INTO notes_items (text) VALUES ('a')"));
    database = reopen(database, [
      {
        name: "notes",
        migrations: [
          ...notes.migrations,
          { up: (sql) => sql.exec("ALTER TABLE notes_items ADD COLUMN pinned INTEGER") },
        ],
      },
    ]);
    expect(database.read((sql) => sql.all("SELECT text, pinned FROM notes_items"))).toEqual([
      { text: "a", pinned: null },
    ]);
    expect(versions(database)).toEqual([{ module: "notes", version: 2, min_reader_version: 1 }]);
  });

  it("migrates several modules independently", () => {
    const tags: SchemaModule = {
      name: "tags",
      migrations: [{ up: (sql) => sql.exec("CREATE TABLE tags_items (name TEXT)") }],
    };
    let database = open([notes]);
    database = reopen(database, [notes, tags]);
    expect(tableNames(database)).toEqual(["notes_items", "schema_versions", "tags_items"]);
    expect(versions(database).map((row) => [row.module, row.version])).toEqual([
      ["notes", 1],
      ["tags", 1],
    ]);
  });

  it("rolls every migration back when one fails, so the next open retries from the same state", () => {
    const failing: SchemaModule = {
      name: "notes",
      migrations: [
        ...notes.migrations,
        {
          up: (sql) => {
            sql.exec("CREATE TABLE notes_extra (id INTEGER)");
            throw new Error("migration bug");
          },
        },
      ],
    };
    expect(() =>
      openDaemonDatabase({ path: databasePath, modules: [failing], logger: createTestLogger() }),
    ).toThrow(DatabaseOpenError);
    const database = open([]);
    expect(tableNames(database)).toEqual(["schema_versions"]);
  });

  it("opens a database a newer daemon changed additively, and ignores stores it does not know", () => {
    const newer: SchemaModule = {
      name: "notes",
      migrations: [
        ...notes.migrations,
        { up: (sql) => sql.exec("ALTER TABLE notes_items ADD COLUMN pinned INTEGER") },
      ],
    };
    const unknownStore: SchemaModule = {
      name: "future",
      migrations: [{ up: (sql) => sql.exec("CREATE TABLE future_items (id INTEGER)") }],
    };
    let database = open([newer, unknownStore]);
    database.write((sql) => sql.run("INSERT INTO notes_items (text, pinned) VALUES ('a', 1)"));
    database = reopen(database, [notes]);
    expect(database.read((sql) => sql.all("SELECT text FROM notes_items"))).toEqual([
      { text: "a" },
    ]);
    expect(versions(database)).toEqual([
      { module: "future", version: 1, min_reader_version: 1 },
      { module: "notes", version: 2, min_reader_version: 1 },
    ]);
  });

  it("refuses a database a newer daemon changed in a way this daemon cannot read", () => {
    const breaking: SchemaModule = {
      name: "notes",
      migrations: [
        ...notes.migrations,
        { up: (sql) => sql.exec("DROP TABLE notes_items"), breaking: true },
      ],
    };
    open([breaking]).close();
    opened.length = 0;
    let error: unknown;
    try {
      openDaemonDatabase({ path: databasePath, modules: [notes], logger: createTestLogger() });
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(DatabaseSchemaTooNewError);
    expect(error).toMatchObject({ module: "notes", minReaderVersion: 2, knownVersion: 1 });
    expect((error as Error).message).toContain(databasePath);
  });

  it("refuses a database a newer daemon changed without mutating journal_mode or creating WAL sidecars", () => {
    const future = new DatabaseSync(databasePath);
    try {
      future.exec("PRAGMA journal_mode = DELETE");
      future.exec(
        "CREATE TABLE schema_versions (" +
          "module TEXT PRIMARY KEY, version INTEGER NOT NULL, min_reader_version INTEGER NOT NULL)",
      );
      future
        .prepare(
          "INSERT INTO schema_versions (module, version, min_reader_version) VALUES (?, ?, ?)",
        )
        .run("notes", 2, 2);
    } finally {
      future.close();
    }
    const bytesBefore = readFileSync(databasePath);
    expect(readdirSync(directory)).toEqual(["paseo.db"]);

    expect(() =>
      openDaemonDatabase({ path: databasePath, modules: [notes], logger: createTestLogger() }),
    ).toThrow(DatabaseSchemaTooNewError);

    expect(readdirSync(directory)).toEqual(["paseo.db"]);
    expect(readFileSync(databasePath).equals(bytesBefore)).toBe(true);
    const probe = new DatabaseSync(databasePath);
    try {
      expect(probe.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
    } finally {
      probe.close();
    }
  });

  it("fails with the path when the file is not a database", () => {
    const corrupt = path.join(directory, "corrupt.db");
    writeFileSync(corrupt, "this is not a sqlite file, it is some text long enough to be read");
    let error: unknown;
    try {
      openDaemonDatabase({ path: corrupt, modules: [notes], logger: createTestLogger() });
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(DatabaseOpenError);
    expect((error as Error).message).toContain(corrupt);
  });
});

function insert(sql: WriteSql, text: string): void {
  sql.run("INSERT INTO notes_items (text) VALUES (?)", text);
}

function insertThenThrow(sql: WriteSql, text: string): never {
  insert(sql, text);
  throw new Error(`failed after ${text}`);
}

function texts(database: DaemonDatabase): string[] {
  return database.read((sql) =>
    sql.all<{ text: string }>("SELECT text FROM notes_items ORDER BY id").map((row) => row.text),
  );
}

it.skipIf(process.platform === "win32")(
  "keeps the database and its WAL files private to the user, including a file created readable",
  () => {
    const umask = process.umask(0o022);
    try {
      writeFileSync(databasePath, "", { mode: 0o644 });
      const database = open([notes]);
      database.write((sql) => insert(sql, "secret"));
      for (const file of [databasePath, `${databasePath}-wal`, `${databasePath}-shm`]) {
        expect({ file, mode: statSync(file).mode & 0o777 }).toEqual({ file, mode: 0o600 });
      }
    } finally {
      process.umask(umask);
    }
  },
);

it("rolls a write back when its callback throws", () => {
  const database = open([notes]);
  expect(() => database.write((sql) => insertThenThrow(sql, "lost"))).toThrow("failed after lost");
  expect(count(database, "notes_items")).toBe(0);
});

it("rolls back only a nested write that throws", () => {
  const database = open([notes]);
  const writeOuter = (sql: WriteSql) => {
    insert(sql, "outer");
    expect(() => database.write((inner) => insertThenThrow(inner, "inner"))).toThrow(
      "failed after inner",
    );
    database.write((inner) => insert(inner, "second"));
  };
  database.write(writeOuter);
  expect(texts(database)).toEqual(["outer", "second"]);
});

it("joins a read nested in a write, which sees the write's uncommitted rows", () => {
  const database = open([notes]);
  database.write((sql) => {
    insert(sql, "pending");
    expect(count(database, "notes_items")).toBe(1);
  });
});

it("refuses a write inside a read", () => {
  const database = open([notes]);
  const writeInsideRead = () => database.write((sql) => insert(sql, "late"));
  expect(() => database.read(writeInsideRead)).toThrow(/inside a read/);
});

it("refuses an asynchronous callback and rolls its work back", () => {
  const database = open([notes]);
  const writeAsync = async (sql: WriteSql) => insert(sql, "async");
  expect(() => database.write(writeAsync)).toThrow(/synchronous/);
  expect(count(database, "notes_items")).toBe(0);
});

it("invalidates a handle once its callback returns", () => {
  const database = open([notes]);
  let leaked: WriteSql | undefined;
  database.write((sql) => {
    leaked = sql;
  });
  expect(() => insert(leaked!, "late")).toThrow(/after its transaction/);
  expect(count(database, "notes_items")).toBe(0);
});

it("closes an unfinished iterator before the transaction ends", () => {
  const database = open([notes]);
  database.write((sql) => ["a", "b", "c"].forEach((text) => insert(sql, text)));
  let rest: Iterator<unknown> | undefined;
  const first = database.read((sql) => {
    const iterator = sql.iterate("SELECT text FROM notes_items ORDER BY id")[Symbol.iterator]();
    rest = iterator;
    return iterator.next().value;
  });
  expect(first).toEqual({ text: "a" });
  expect(() => rest!.next()).toThrow(/after its transaction/);
  // A statement left open makes schema changes fail with "database table is locked".
  database.write((sql) => sql.exec("DROP TABLE notes_items"));
  expect(tableNames(database)).toEqual(["schema_versions"]);
});

it("refuses to reuse a statement that an unfinished iterator holds", () => {
  const database = open([notes]);
  database.write((sql) => insert(sql, "a"));
  const query = "SELECT text FROM notes_items";
  const reuse = (sql: ReadSql) => {
    sql.iterate(query)[Symbol.iterator]().next();
    expect(() => sql.all(query)).toThrow(/already iterating/);
  };
  database.read(reuse);
});

it.skipIf(process.platform === "win32")(
  "creates a brand-new database and its WAL files with 0o600 permissions under a permissive umask",
  () => {
    const umask = process.umask(0o022);
    try {
      const database = open([notes]);
      database.write((sql) => insert(sql, "secret"));
      for (const file of [databasePath, `${databasePath}-wal`, `${databasePath}-shm`]) {
        expect({ file, mode: statSync(file).mode & 0o777 }).toEqual({ file, mode: 0o600 });
      }
    } finally {
      process.umask(umask);
    }
  },
);

it("preserves the original error when SQLite auto-rolls back the outer transaction inside a savepoint", () => {
  const strict: SchemaModule = {
    name: "strict",
    migrations: [
      {
        up: (sql) =>
          sql.exec(
            "CREATE TABLE strict_items (id INTEGER PRIMARY KEY, code TEXT UNIQUE ON CONFLICT ROLLBACK)",
          ),
      },
    ],
  };
  const database = open([strict]);
  database.write((sql) => sql.run("INSERT INTO strict_items (code) VALUES (?)", "dup"));

  let caught: unknown;
  try {
    database.write((outer) => {
      outer.run("INSERT INTO strict_items (code) VALUES (?)", "rolled-back");
      database.write((inner) => {
        inner.run("INSERT INTO strict_items (code) VALUES (?)", "dup");
      });
    });
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).message).toMatch(/UNIQUE constraint failed/i);
  expect((caught as Error).message).not.toMatch(/no such savepoint/i);
  expect(
    database.read((sql) =>
      sql.all<{ code: string }>("SELECT code FROM strict_items ORDER BY id").map((row) => row.code),
    ),
  ).toEqual(["dup"]);
  database.write((sql) => sql.run("INSERT INTO strict_items (code) VALUES (?)", "after"));
  expect(
    database.read((sql) =>
      sql.all<{ code: string }>("SELECT code FROM strict_items ORDER BY id").map((row) => row.code),
    ),
  ).toEqual(["dup", "after"]);
});

describe("statement cache hardening", () => {
  const MAX_CACHED_PARAM_BYTES = 64 * 1024;

  it("bypasses the statement cache when bound parameters exceed 64 KiB", () => {
    const blobs: SchemaModule = {
      name: "blobs",
      migrations: [
        {
          up: (sql) =>
            sql.exec("CREATE TABLE blobs_items (id INTEGER PRIMARY KEY, text TEXT, raw BLOB)"),
        },
      ],
    };
    const database = open([blobs]);
    const largeString = "a".repeat(MAX_CACHED_PARAM_BYTES + 1);
    const largeMultibyte = "€".repeat(30_000); // 30k chars, 90k UTF-8 bytes > 64 KiB
    const largeUint8 = new Uint8Array(MAX_CACHED_PARAM_BYTES + 1);
    largeUint8[0] = 7;
    const largeBuffer = Buffer.alloc(MAX_CACHED_PARAM_BYTES + 1, 9);
    const boundaryString = "b".repeat(MAX_CACHED_PARAM_BYTES);

    database.write((sql) => {
      sql.run("INSERT INTO blobs_items (text) VALUES (?)", largeString);
      sql.run("INSERT INTO blobs_items (text) VALUES (?)", largeMultibyte);
      sql.run("INSERT INTO blobs_items (raw) VALUES (?)", largeUint8);
      sql.run("INSERT INTO blobs_items (raw) VALUES (?)", largeBuffer);
      sql.run("INSERT INTO blobs_items (text) VALUES (?)", boundaryString);
    });

    const rows = database.read((sql) =>
      sql.all<{ text: string | null; raw: Uint8Array | null }>(
        "SELECT text, raw FROM blobs_items ORDER BY id",
      ),
    );
    expect(rows[0].text?.length).toBe(MAX_CACHED_PARAM_BYTES + 1);
    expect(rows[1].text?.length).toBe(30_000);
    expect(rows[2].raw?.byteLength).toBe(MAX_CACHED_PARAM_BYTES + 1);
    expect(rows[2].raw?.[0]).toBe(7);
    expect(rows[3].raw?.byteLength).toBe(MAX_CACHED_PARAM_BYTES + 1);
    expect(rows[3].raw?.[0]).toBe(9);
    expect(rows[4].text?.length).toBe(MAX_CACHED_PARAM_BYTES);

    // An open cached iterator blocks re-entry on the same SQL, whereas bypassed (>64 KiB) calls
    // prepare a one-shot statement and do not collide with the cached statement.
    const probeQuery = "SELECT id FROM blobs_items WHERE id = 1 AND ? IS NOT NULL";
    function reuseCachedIterator(sql: ReadSql): void {
      sql.iterate(probeQuery, "small")[Symbol.iterator]().next();
      expect(() => sql.all(probeQuery, "small")).toThrow(/already iterating/);
      expect(() => sql.all(probeQuery, boundaryString)).toThrow(/already iterating/);
      expect(sql.all<{ id: number }>(probeQuery, largeString)).toEqual([{ id: 1 }]);
      expect(sql.all<{ id: number }>(probeQuery, largeMultibyte)).toEqual([{ id: 1 }]);
      expect(sql.all<{ id: number }>(probeQuery, largeUint8)).toEqual([{ id: 1 }]);
      expect(sql.all<{ id: number }>(probeQuery, largeBuffer)).toEqual([{ id: 1 }]);
    }
    database.read(reuseCachedIterator);

    // Conversely, iterating with a >64 KiB param does not occupy the cached entry for that SQL.
    function iterateLargeThenSmall(sql: ReadSql): void {
      sql.iterate(probeQuery, largeString)[Symbol.iterator]().next();
      expect(sql.all<{ id: number }>(probeQuery, "small")).toEqual([{ id: 1 }]);
    }
    database.read(iterateLargeThenSmall);
  });

  it("handles more distinct statements than the LRU limit while protecting active iterators", () => {
    const database = open([notes]);
    const query = (index: number) => `SELECT ${index} AS n`;

    function saturateCacheWithActiveIterator(sql: ReadSql): void {
      const first = sql.iterate<{ n: number }>(query(0))[Symbol.iterator]().next();
      expect(first).toEqual({ done: false, value: { n: 0 } });
      for (let index = 1; index <= 300; index++) {
        expect(sql.get<{ n: number }>(query(index))).toEqual({ n: index });
      }
      // Active iterator was never evicted by the 300 newer queries.
      expect(() => sql.all(query(0))).toThrow(/already iterating/);
    }
    database.read(saturateCacheWithActiveIterator);

    // Re-running older queries after saturation succeeds cleanly.
    expect(database.read((sql) => sql.get<{ n: number }>(query(0)))).toEqual({ n: 0 });
    expect(database.read((sql) => sql.get<{ n: number }>(query(1)))).toEqual({ n: 1 });
  });

  it("evicts a cached statement when run, get, all, or iterate throws so reuse succeeds cleanly", () => {
    const database = open([notes]);

    const insertById = "INSERT INTO notes_items (id, text) VALUES (?, ?)";
    function insertDuplicate(sql: WriteSql): void {
      sql.run(insertById, 1, "dup");
    }
    database.write((sql) => sql.run(insertById, 1, '{"a":1}'));
    expect(() => database.write(insertDuplicate)).toThrow(/UNIQUE/);
    database.write((sql) => sql.run(insertById, 2, '{"a":2}'));

    const getJson = "SELECT json_extract(?, '$.a') AS a /* get */";
    function getInvalidJson(sql: ReadSql): unknown {
      return sql.get(getJson, "not json");
    }
    expect(database.read((sql) => sql.get<{ a: number }>(getJson, '{"a":1}'))).toEqual({ a: 1 });
    expect(() => database.read(getInvalidJson)).toThrow(/malformed JSON/i);
    expect(database.read((sql) => sql.get<{ a: number }>(getJson, '{"a":3}'))).toEqual({ a: 3 });

    const allJson = "SELECT json_extract(?, '$.a') AS a /* all */";
    function allInvalidJson(sql: ReadSql): unknown {
      return sql.all(allJson, "not json");
    }
    expect(database.read((sql) => sql.all<{ a: number }>(allJson, '{"a":1}'))).toEqual([{ a: 1 }]);
    expect(() => database.read(allInvalidJson)).toThrow(/malformed JSON/i);
    expect(database.read((sql) => sql.all<{ a: number }>(allJson, '{"a":4}'))).toEqual([{ a: 4 }]);

    const iterateJson = "SELECT json_extract(text, '$.a') AS a FROM notes_items ORDER BY id";
    expect(database.read((sql) => Array.from(sql.iterate<{ a: number }>(iterateJson)))).toEqual([
      { a: 1 },
      { a: 2 },
    ]);

    database.write((sql) => sql.run(insertById, 3, "not json"));
    function failMidIterationThenReuseInSameTx(sql: ReadSql): void {
      const iterator = sql.iterate<{ a: number }>(iterateJson)[Symbol.iterator]();
      expect(iterator.next()).toEqual({ done: false, value: { a: 1 } });
      expect(iterator.next()).toEqual({ done: false, value: { a: 2 } });
      expect(() => iterator.next()).toThrow(/malformed JSON/i);
      // After throwing mid-iteration, the statement is closed and evicted, so starting a fresh
      // iteration in the same transaction does not throw "already iterating".
      const retry = sql.iterate<{ a: number }>(iterateJson)[Symbol.iterator]();
      expect(retry.next()).toEqual({ done: false, value: { a: 1 } });
    }
    database.read(failMidIterationThenReuseInSameTx);

    database.write((sql) => sql.run("DELETE FROM notes_items WHERE id = ?", 3));
    expect(database.read((sql) => Array.from(sql.iterate<{ a: number }>(iterateJson)))).toEqual([
      { a: 1 },
      { a: 2 },
    ]);
  });
});

it("checkpoints the WAL off the daemon thread with a 10,000-page writer backstop, and does not restart it within 3 s of steady writes", async () => {
  const database = open([notes]);
  expect(
    database.read((sql) => sql.get<{ wal_autocheckpoint: number }>("PRAGMA wal_autocheckpoint")),
  ).toEqual({ wal_autocheckpoint: 10_000 });
  const fileSize = () => statSync(databasePath).size;
  const before = fileSize();
  const writeBatch = (sql: WriteSql) => {
    for (let row = 0; row < 50; row++) insert(sql, "x".repeat(1000));
  };
  for (let batch = 0; batch < 20; batch++) database.write(writeBatch);

  // The write that restarts the WAL syncs it on this thread and changes the salt in its header.
  const walSalt = () => readFileSync(`${databasePath}-wal`).readUInt32BE(16);
  const salts = new Set([walSalt()]);
  for (let write = 0; write < 30; write++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    database.write((sql) => insert(sql, "steady"));
    salts.add(walSalt());
  }
  expect(salts.size).toBe(1);

  // Writes go to the WAL. Only a checkpoint copies them into the database file.
  await vi.waitFor(() => expect(fileSize()).toBeGreaterThan(before + 500_000), {
    timeout: 20_000,
    interval: 50,
  });
});

it("keeps checkpointing on-thread when the database does not enter WAL mode", () => {
  const database = openDaemonDatabase({
    path: ":memory:",
    modules: [notes],
    logger: createTestLogger(),
  });
  opened.push(database);
  database.write((sql) => insert(sql, "in-memory"));
  expect(
    database.read((sql) => ({
      journalMode: sql.get<{ journal_mode: string }>("PRAGMA journal_mode")!.journal_mode,
      walAutocheckpoint: sql.get<{ wal_autocheckpoint: number }>("PRAGMA wal_autocheckpoint")!
        .wal_autocheckpoint,
    })),
  ).toEqual({ journalMode: "memory", walAutocheckpoint: 1000 });
});

it("rejects every call after close", () => {
  const database = open([notes]);
  database.close();
  expect(() => database.read((sql) => sql.all("SELECT 1"))).toThrow(DatabaseClosedError);
  expect(() => database.close()).not.toThrow();
});

describe("the WAL checkpointer", () => {
  it("stops and closes its connection when asked, without reporting an exit", () => {
    open([notes]).write((sql) => insert(sql, "a"));
    let exited = false;
    const checkpointer = new WalCheckpointer({
      path: databasePath,
      logger: createTestLogger(),
      onExit: () => {
        exited = true;
      },
    });
    expect(checkpointer.stop()).toBe(true);
    expect(exited).toBe(false);
  });

  it("reports a worker that ends on its own, so the database can checkpoint itself again", async () => {
    let exited = false;
    const checkpointer = new WalCheckpointer({
      path: path.join(directory, "missing", "paseo.db"),
      logger: createTestLogger(),
      onExit: () => {
        exited = true;
      },
    });
    await vi.waitFor(() => expect(exited).toBe(true), { timeout: 10_000, interval: 20 });
    expect(checkpointer.stop()).toBe(true);
  });

  it("keeps retrying with capped exponential backoff across transient locks, logs degraded and recovered diagnostics, and recovers without exiting", async () => {
    const events: Array<{
      level: number;
      msg: string;
      degraded?: boolean;
      consecutiveFailures?: number;
      nextRetryMs?: number;
      previousFailures?: number;
    }> = [];
    const logger = pino(
      { level: "info" },
      { write: (line: string) => void events.push(JSON.parse(line)) },
    );
    const blocker = new DatabaseSync(databasePath);
    blocker.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
    blocker.exec("CREATE TABLE notes_items (id INTEGER PRIMARY KEY, text TEXT NOT NULL)");
    const sizeBefore = statSync(databasePath).size;
    blocker.exec("PRAGMA locking_mode = EXCLUSIVE");
    blocker.exec("BEGIN EXCLUSIVE");
    const insertRow = blocker.prepare("INSERT INTO notes_items (text) VALUES (?)");
    for (let row = 0; row < 400; row++) insertRow.run(`locked-${"z".repeat(1000)}`);

    let exited = false;
    const checkpointer = new WalCheckpointer({
      path: databasePath,
      logger,
      onExit: () => {
        exited = true;
      },
      intervalMs: 15,
      maxBackoffMs: 60,
      degradedThreshold: 3,
      busyTimeoutMs: 0,
    });
    const countFailedEvents = () =>
      events.filter((entry) => entry.msg === "Database WAL checkpoint failed").length;
    const hasRecoveredEvent = () =>
      events.some((entry) => entry.msg === "Database WAL checkpointer recovered");
    try {
      await vi.waitFor(() => expect(countFailedEvents()).toBeGreaterThanOrEqual(6), {
        timeout: 5_000,
        interval: 15,
      });
      expect(exited).toBe(false);
      const degradedLog = events.find(
        (entry) => entry.msg === "Database WAL checkpointer degraded; continuing with backoff",
      );
      expect(degradedLog).toMatchObject({
        degraded: true,
        consecutiveFailures: 3,
      });
      const failedLogs = events.filter((entry) => entry.msg === "Database WAL checkpoint failed");
      expect(failedLogs.some((entry) => (entry.nextRetryMs ?? 0) === 60)).toBe(true);

      // Release lock and verify the worker recovers, resets backoff, and checkpoints WAL.
      blocker.exec("COMMIT");
      blocker.exec("PRAGMA locking_mode = NORMAL; SELECT 1 FROM notes_items LIMIT 1;");

      await vi.waitFor(() => expect(hasRecoveredEvent()).toBe(true), {
        timeout: 5_000,
        interval: 15,
      });
      await vi.waitFor(
        () => expect(statSync(databasePath).size).toBeGreaterThan(sizeBefore + 200_000),
        { timeout: 5_000, interval: 15 },
      );
      const recoveredLog = events.find(
        (entry) => entry.msg === "Database WAL checkpointer recovered",
      );
      expect(recoveredLog?.degraded).toBe(false);
      expect(recoveredLog?.previousFailures).toBeGreaterThanOrEqual(6);
      expect(exited).toBe(false);
      expect(checkpointer.stop()).toBe(true);
    } finally {
      checkpointer.stop();
      try {
        if (blocker.isTransaction) blocker.exec("ROLLBACK");
        blocker.close();
      } catch {
        // Already closed.
      }
    }
  });

  it("opens with hardened PRAGMAs and waits through an exclusive lock before resuming checkpoints", async () => {
    const writer = new DatabaseSync(databasePath);
    writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
    writer.exec("CREATE TABLE notes_items (id INTEGER PRIMARY KEY, text TEXT NOT NULL)");
    const sizeBefore = statSync(databasePath).size;

    writer.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;");
    const insertRow = writer.prepare("INSERT INTO notes_items (text) VALUES (?)");
    for (let row = 0; row < 400; row++) insertRow.run(`locked-${"z".repeat(1000)}`);

    const warnings: string[] = [];
    const logger = pino(
      { level: "warn" },
      { write: (line: string) => void warnings.push(JSON.parse(line).msg) },
    );
    let exited = false;
    const checkpointer = new WalCheckpointer({
      path: databasePath,
      logger,
      onExit: () => {
        exited = true;
      },
      intervalMs: 20,
    });

    try {
      // Spawn two sequential 0ms-timeout probes while the exclusive lock is held: proves the lock
      // rejects immediate open/PRAGMA attempts and ensures the 5000ms worker started earlier has
      // entered SQLite's busy wait before we release the lock.
      for (let attempt = 0; attempt < 2; attempt++) {
        const probeWarnings: string[] = [];
        const probe = new WalCheckpointer({
          path: databasePath,
          logger: pino(
            { level: "warn" },
            { write: (line: string) => void probeWarnings.push(JSON.parse(line).error ?? "") },
          ),
          onExit: () => {},
          intervalMs: 20,
          busyTimeoutMs: 0,
        });
        const hasLockedWarning = () => probeWarnings.some((message) => /locked/i.test(message));
        try {
          await vi.waitFor(() => expect(hasLockedWarning()).toBe(true), {
            timeout: 10_000,
            interval: 20,
          });
        } finally {
          probe.stop();
        }
      }

      // Release the exclusive lock and verify the 5000ms checkpointer completes its PRAGMAs and
      // checkpoints the WAL into the database file without warnings or exiting.
      writer.exec("COMMIT");
      writer.exec("PRAGMA locking_mode = NORMAL; SELECT 1 FROM notes_items LIMIT 1;");

      await vi.waitFor(
        () => expect(statSync(databasePath).size).toBeGreaterThan(sizeBefore + 200_000),
        { timeout: 10_000, interval: 20 },
      );
      expect(checkpointer.stop()).toBe(true);
      expect(exited).toBe(false);
      expect(warnings).toEqual([]);
    } finally {
      checkpointer.stop();
      try {
        if (writer.isTransaction) writer.exec("ROLLBACK");
        writer.close();
      } catch {
        // Already closed.
      }
    }
  });
});

describe("a checkpointer that ends while the database cannot take the fallback", () => {
  it("logs a warning instead of throwing from the worker's exit event", async () => {
    const warnings: string[] = [];
    const logger = pino(
      { level: "warn" },
      { write: (line: string) => void warnings.push(JSON.parse(line).msg) },
    );
    const connection = new DatabaseSync(databasePath);
    connection.exec("PRAGMA journal_mode = WAL");
    connection.exec("CREATE TABLE notes_items (id INTEGER PRIMARY KEY, text TEXT NOT NULL)");
    const database = new SqliteDaemonDatabase(connection, logger);
    // The worker opens a file that does not exist, so it ends on its own after the first write.
    database.checkpointOffThread(path.join(directory, "missing", "paseo.db"));
    database.write((sql) => insert(sql, "a"));
    // The connection closes before the worker's exit event reaches the daemon thread.
    connection.close();
    await vi.waitFor(
      () => expect(warnings).toContain("Database could not resume its own WAL checkpoints"),
      { timeout: 10_000, interval: 20 },
    );
  });
});
