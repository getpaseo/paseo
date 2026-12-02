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
import {
  STATEMENT_CACHE_MAX_ENTRIES,
  STATEMENT_CACHE_MAX_PARAM_BYTES,
  SqliteDaemonDatabase,
} from "./internal/daemon-database.js";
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
  rmSync(directory, { recursive: true, force: true });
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
    const database = open([blobs]) as SqliteDaemonDatabase;
    const insertText = "INSERT INTO blobs_items (text) VALUES (?)";
    const insertMultibyte = "INSERT INTO blobs_items (text) VALUES (?) /* multibyte */";
    const insertUint8 = "INSERT INTO blobs_items (raw) VALUES (?) /* uint8 */";
    const insertBuffer = "INSERT INTO blobs_items (raw) VALUES (?) /* buffer */";
    const insertSmall = "INSERT INTO blobs_items (text) VALUES (?) /* small */";

    const largeString = "a".repeat(STATEMENT_CACHE_MAX_PARAM_BYTES + 1);
    const largeMultibyte = "€".repeat(30_000); // 30k chars, 90k UTF-8 bytes > 64 KiB
    const largeUint8 = new Uint8Array(STATEMENT_CACHE_MAX_PARAM_BYTES + 1);
    largeUint8[0] = 7;
    const largeBuffer = Buffer.alloc(STATEMENT_CACHE_MAX_PARAM_BYTES + 1, 9);
    const boundaryString = "b".repeat(STATEMENT_CACHE_MAX_PARAM_BYTES);

    database.write((sql) => {
      sql.run(insertText, largeString);
      sql.run(insertMultibyte, largeMultibyte);
      sql.run(insertUint8, largeUint8);
      sql.run(insertBuffer, largeBuffer);
      sql.run(insertSmall, boundaryString);
    });

    expect(database.hasCachedStatement(insertText)).toBe(false);
    expect(database.hasCachedStatement(insertMultibyte)).toBe(false);
    expect(database.hasCachedStatement(insertUint8)).toBe(false);
    expect(database.hasCachedStatement(insertBuffer)).toBe(false);
    expect(database.hasCachedStatement(insertSmall)).toBe(true);

    const rows = database.read((sql) =>
      sql.all<{ text: string | null; raw: Uint8Array | null }>(
        "SELECT text, raw FROM blobs_items ORDER BY id",
      ),
    );
    expect(rows[0].text?.length).toBe(STATEMENT_CACHE_MAX_PARAM_BYTES + 1);
    expect(rows[1].text?.length).toBe(30_000);
    expect(rows[2].raw?.byteLength).toBe(STATEMENT_CACHE_MAX_PARAM_BYTES + 1);
    expect(rows[2].raw?.[0]).toBe(7);
    expect(rows[3].raw?.byteLength).toBe(STATEMENT_CACHE_MAX_PARAM_BYTES + 1);
    expect(rows[3].raw?.[0]).toBe(9);
    expect(rows[4].text?.length).toBe(STATEMENT_CACHE_MAX_PARAM_BYTES);
  });

  it("caps the statement cache at its LRU limit and evicts least-recently-used entries", () => {
    const database = open([notes]) as SqliteDaemonDatabase;
    const query = (index: number) => `SELECT ${index} AS n`;

    database.read((sql) => {
      for (let index = 0; index < STATEMENT_CACHE_MAX_ENTRIES; index++) {
        expect(sql.get<{ n: number }>(query(index))).toEqual({ n: index });
      }
      expect(database.cachedStatementCount).toBe(STATEMENT_CACHE_MAX_ENTRIES);

      // Refresh entry 0 so entry 1 becomes least recently used.
      expect(sql.get<{ n: number }>(query(0))).toEqual({ n: 0 });
      expect(sql.get<{ n: number }>(query(STATEMENT_CACHE_MAX_ENTRIES))).toEqual({
        n: STATEMENT_CACHE_MAX_ENTRIES,
      });

      expect(database.cachedStatementCount).toBe(STATEMENT_CACHE_MAX_ENTRIES);
      expect(database.hasCachedStatement(query(0))).toBe(true);
      expect(database.hasCachedStatement(query(1))).toBe(false);
      expect(database.hasCachedStatement(query(STATEMENT_CACHE_MAX_ENTRIES))).toBe(true);
    });
  });

  it("evicts a cached statement when run, get, all, or iterate throws", () => {
    const database = open([notes]) as SqliteDaemonDatabase;

    const insertById = "INSERT INTO notes_items (id, text) VALUES (?, ?)";
    function insertDuplicate(sql: WriteSql): void {
      sql.run(insertById, 1, "dup");
    }
    database.write((sql) => sql.run(insertById, 1, '{"a":1}'));
    expect(database.hasCachedStatement(insertById)).toBe(true);
    expect(() => database.write(insertDuplicate)).toThrow(/UNIQUE/);
    expect(database.hasCachedStatement(insertById)).toBe(false);
    database.write((sql) => sql.run(insertById, 2, '{"a":2}'));
    expect(database.hasCachedStatement(insertById)).toBe(true);

    const getJson = "SELECT json_extract(?, '$.a') AS a /* get */";
    function getInvalidJson(sql: ReadSql): unknown {
      return sql.get(getJson, "not json");
    }
    expect(database.read((sql) => sql.get<{ a: number }>(getJson, '{"a":1}'))).toEqual({ a: 1 });
    expect(database.hasCachedStatement(getJson)).toBe(true);
    expect(() => database.read(getInvalidJson)).toThrow(/malformed JSON/i);
    expect(database.hasCachedStatement(getJson)).toBe(false);
    expect(database.read((sql) => sql.get<{ a: number }>(getJson, '{"a":3}'))).toEqual({ a: 3 });

    const allJson = "SELECT json_extract(?, '$.a') AS a /* all */";
    function allInvalidJson(sql: ReadSql): unknown {
      return sql.all(allJson, "not json");
    }
    expect(database.read((sql) => sql.all<{ a: number }>(allJson, '{"a":1}'))).toEqual([{ a: 1 }]);
    expect(database.hasCachedStatement(allJson)).toBe(true);
    expect(() => database.read(allInvalidJson)).toThrow(/malformed JSON/i);
    expect(database.hasCachedStatement(allJson)).toBe(false);
    expect(database.read((sql) => sql.all<{ a: number }>(allJson, '{"a":4}'))).toEqual([{ a: 4 }]);

    const iterateJson = "SELECT json_extract(text, '$.a') AS a FROM notes_items ORDER BY id";
    function consumeUntilFailure(sql: ReadSql): void {
      const iterator = sql.iterate<{ a: number }>(iterateJson)[Symbol.iterator]();
      expect(iterator.next()).toEqual({ done: false, value: { a: 1 } });
      expect(iterator.next()).toEqual({ done: false, value: { a: 2 } });
      iterator.next();
    }
    expect(database.read((sql) => Array.from(sql.iterate<{ a: number }>(iterateJson)))).toEqual([
      { a: 1 },
      { a: 2 },
    ]);
    expect(database.hasCachedStatement(iterateJson)).toBe(true);

    database.write((sql) => sql.run(insertById, 3, "not json"));
    expect(() => database.read(consumeUntilFailure)).toThrow(/malformed JSON/i);
    expect(database.hasCachedStatement(iterateJson)).toBe(false);

    database.write((sql) => sql.run("DELETE FROM notes_items WHERE id = ?", 3));
    expect(database.read((sql) => Array.from(sql.iterate<{ a: number }>(iterateJson)))).toEqual([
      { a: 1 },
      { a: 2 },
    ]);
  });
});

it("checkpoints the WAL off the daemon thread with a 10,000-page writer backstop", async () => {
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
  // Writes go to the WAL. Only a checkpoint copies them into the database file.
  await vi.waitFor(() => expect(fileSize()).toBeGreaterThan(before + 500_000), {
    timeout: 10_000,
    interval: 50,
  });
});

it("skips off-thread WAL checkpointing when journal_mode is not wal", () => {
  const connection = new DatabaseSync(databasePath);
  connection.exec("PRAGMA journal_mode = DELETE");
  connection.exec("CREATE TABLE notes_items (id INTEGER PRIMARY KEY, text TEXT NOT NULL)");
  const database = new SqliteDaemonDatabase(connection, createTestLogger());
  opened.push(database);

  database.checkpointOffThread(databasePath);
  database.write((sql) => insert(sql, "on-thread"));

  expect(
    database.read((sql) => ({
      journalMode: sql.get<{ journal_mode: string }>("PRAGMA journal_mode")!.journal_mode,
      walAutocheckpoint: sql.get<{ wal_autocheckpoint: number }>("PRAGMA wal_autocheckpoint")!
        .wal_autocheckpoint,
    })),
  ).toEqual({ journalMode: "delete", walAutocheckpoint: 1000 });
  expect(database.isCheckpointerActive).toBe(false);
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

  it("backs off and exits after repeated checkpoint failures instead of looping forever", async () => {
    const warnings: string[] = [];
    const logger = pino(
      { level: "warn" },
      { write: (line: string) => void warnings.push(JSON.parse(line).msg) },
    );
    const blocker = new DatabaseSync(databasePath);
    blocker.exec("CREATE TABLE notes_items (id INTEGER PRIMARY KEY, text TEXT NOT NULL)");
    blocker.exec("PRAGMA locking_mode = EXCLUSIVE");
    blocker.exec("BEGIN EXCLUSIVE");
    blocker.exec("INSERT INTO notes_items (text) VALUES ('locked')");

    let exited = false;
    const checkpointer = new WalCheckpointer({
      path: databasePath,
      logger,
      onExit: () => {
        exited = true;
      },
      intervalMs: 25,
      maxConsecutiveFailures: 3,
      busyTimeoutMs: 0,
    });
    try {
      await vi.waitFor(() => expect(exited).toBe(true), { timeout: 5_000, interval: 20 });
      expect(warnings.filter((msg) => msg === "Database WAL checkpoint failed")).toHaveLength(3);
      expect(checkpointer.stop()).toBe(true);
    } finally {
      checkpointer.stop();
      blocker.exec("ROLLBACK");
      blocker.close();
    }
  });

  it("opens with hardened PRAGMAs and waits through a brief exclusive lock", async () => {
    const database = open([notes]);
    database.write((sql) => {
      for (let row = 0; row < 20; row++) insert(sql, "w".repeat(1000));
    });
    database.close();
    opened.length = 0;

    const blocker = new DatabaseSync(databasePath);
    blocker.exec("PRAGMA locking_mode = EXCLUSIVE");
    blocker.exec("BEGIN EXCLUSIVE");
    blocker.prepare("INSERT INTO notes_items (text) VALUES (?)").run("locked");

    const warnings: string[] = [];
    const logger = pino(
      { level: "warn" },
      { write: (line: string) => void warnings.push(JSON.parse(line).msg) },
    );

    const checkpointer = new WalCheckpointer({
      path: databasePath,
      logger,
      onExit: () => {},
      intervalMs: 50,
    });

    try {
      await new Promise((resolve) => setTimeout(resolve, 250));
      blocker.exec("COMMIT");
      blocker.close();
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(checkpointer.stop()).toBe(true);
      expect(warnings).toEqual([]);
    } finally {
      checkpointer.stop();
      try {
        blocker.close();
      } catch {
        // Already closed on the happy path.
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
