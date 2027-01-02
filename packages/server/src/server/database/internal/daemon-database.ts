import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import type { Logger } from "pino";
import { createPrivateFileIfMissing, ensurePrivateFile } from "../../private-files.js";
import { WalCheckpointer } from "./wal-checkpointer.js";

export type SqlValue = SQLInputValue;

/** Queries available inside `DaemonDatabase.read`. A handle is valid only inside its callback. */
export interface ReadSql {
  get<T>(sql: string, ...params: SqlValue[]): T | undefined;
  all<T>(sql: string, ...params: SqlValue[]): T[];
  /** Lazy rows. An unfinished iteration is closed when the callback returns. */
  iterate<T>(sql: string, ...params: SqlValue[]): Iterable<T>;
}

/** Queries available inside `DaemonDatabase.write`. */
export interface WriteSql extends ReadSql {
  run(sql: string, ...params: SqlValue[]): { changes: number };
  /** Runs one or more statements without caching them, for schema changes. */
  exec(sql: string): void;
}

export interface Migration {
  up(sql: WriteSql): void;
  /**
   * The change leaves the schema unreadable for a daemon that knows only the earlier migrations,
   * for example a dropped or renamed column. Additive changes leave this unset.
   */
  breaking?: boolean;
}

/** A store's schema: its tables, named with the store's prefix, and their migrations in order. */
export interface SchemaModule {
  name: string;
  /** Append-only. The module's version is the number of migrations applied. */
  migrations: readonly Migration[];
}

/**
 * The daemon's SQLite database. Calls are synchronous and run on the caller's thread, so
 * transactions never interleave. A callback must not be asynchronous: a transaction never spans
 * an `await`.
 */
export interface DaemonDatabase {
  /** One write transaction. A throw rolls it back. Nested in a write, it is a savepoint. */
  write<T>(fn: (sql: WriteSql) => T): T;
  /** One consistent read. Nested in a read or write, it joins the outer transaction. */
  read<T>(fn: (sql: ReadSql) => T): T;
  /** Checkpoints the WAL and closes the file. Later calls throw `DatabaseClosedError`. */
  close(): void;
}

export class DatabaseClosedError extends Error {
  constructor() {
    super("The daemon database is closed");
    this.name = "DatabaseClosedError";
  }
}

/** The database cannot be used: `node:sqlite` is missing, or the file cannot be opened or migrated. */
export class DatabaseOpenError extends Error {
  constructor(
    readonly path: string,
    cause: unknown,
  ) {
    super(`Cannot open the Paseo database at ${path}: ${describeError(cause)}`, { cause });
    this.name = "DatabaseOpenError";
  }
}

/** A newer daemon changed a store's schema in a way this daemon cannot read. */
export class DatabaseSchemaTooNewError extends Error {
  constructor(
    readonly path: string,
    readonly module: string,
    readonly minReaderVersion: number,
    readonly knownVersion: number,
  ) {
    super(
      `The Paseo database at ${path} was changed by a newer Paseo: store '${module}' needs ` +
        `schema version ${minReaderVersion}, this daemon knows version ${knownVersion}. ` +
        "Update Paseo to use it.",
    );
    this.name = "DatabaseSchemaTooNewError";
  }
}

const BUSY_TIMEOUT_MS = 5000;
const JOURNAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;
const SQLITE_DEFAULT_AUTOCHECKPOINT_PAGES = 1000;
const OFF_THREAD_AUTOCHECKPOINT_BACKSTOP_PAGES = 10_000;
const STATEMENT_CACHE_MAX_ENTRIES = 256;
const STATEMENT_CACHE_MAX_PARAM_BYTES = 64 * 1024;

/**
 * Opens the database at `path`, creating the file when absent in a directory that must exist, and
 * brings every module's schema up to date in one transaction. Throws `DatabaseOpenError` or `DatabaseSchemaTooNewError`.
 */
export function openDaemonDatabase(input: {
  path: string;
  modules: readonly SchemaModule[];
  logger: Logger;
}): DaemonDatabase {
  let connection: DatabaseSync | undefined;
  try {
    const sqlite = loadSqlite();
    const isFile = input.path !== ":memory:" && input.path !== "";
    if (isFile) createPrivateFileIfMissing(input.path);
    connection = new sqlite.DatabaseSync(input.path, { timeout: BUSY_TIMEOUT_MS });
    assertSupported(connection);
    // SQLite's built-in LOWER() folds ASCII only; Windows cwd queries need JS Unicode lowercasing.
    connection.function("unicode_lower", { deterministic: true }, (value) =>
      typeof value === "string" ? value.toLowerCase() : value,
    );
    assertCompatibleSchema({ connection, path: input.path, modules: input.modules });
    // The file holds every prompt and reply. Tighten existing files before WAL mode creates
    // sidecars that inherit the database file's mode, and again after migration creates them.
    if (isFile) ensurePrivateDatabaseFiles(input.path);
    if (isEmptyDatabase(connection)) {
      // 16 KiB pages keep most tool-call rows off overflow chains and reduce B-tree depth.
      connection.exec("PRAGMA page_size = 16384");
      connection.exec("PRAGMA auto_vacuum = INCREMENTAL");
    }
    const journalMode = enableWalMode(connection);
    connection.exec(
      [
        "PRAGMA synchronous = NORMAL",
        "PRAGMA checkpoint_fullfsync = ON",
        "PRAGMA foreign_keys = ON",
        "PRAGMA temp_store = MEMORY",
        "PRAGMA cache_size = -65536",
        `PRAGMA journal_size_limit = ${JOURNAL_SIZE_LIMIT_BYTES}`,
      ].join(";"),
    );
    const database = new SqliteDaemonDatabase(connection, input.logger);
    migrate({ database, file: input.path, modules: input.modules });
    if (isFile) {
      try {
        // SQLite clamps mmap_size to min(file_size, SQLITE_MAX_MMAP_SIZE).
        connection.exec("PRAGMA mmap_size = 17179869184");
      } catch {
        // Memory-mapped I/O is optional and may be unsupported on some builds or filesystems.
      }
    }
    if (isFile) ensurePrivateDatabaseFiles(input.path);
    if (isFile) {
      if (journalMode === "wal") {
        database.checkpointOffThread(input.path);
      } else {
        input.logger.warn(
          { journalMode },
          "Database did not enter WAL mode; checkpointing on the daemon thread",
        );
      }
    }
    return database;
  } catch (error) {
    closeAfterFailedOpen({ connection, logger: input.logger });
    if (error instanceof DatabaseSchemaTooNewError) throw error;
    throw new DatabaseOpenError(input.path, error);
  }
}

/** The open already failed; a failing close must not replace that error. */
function closeAfterFailedOpen(input: { connection: DatabaseSync | undefined; logger: Logger }) {
  try {
    input.connection?.close();
  } catch (error) {
    input.logger.warn({ err: error }, "Database connection did not close after a failed open");
  }
}

function ensurePrivateDatabaseFiles(filePath: string): void {
  for (const file of [filePath, `${filePath}-wal`, `${filePath}-shm`]) {
    ensurePrivateFile(file);
  }
}

function isEmptyDatabase(connection: DatabaseSync): boolean {
  const row = connection.prepare("PRAGMA page_count").get() as { page_count?: number } | undefined;
  return row?.page_count === 0;
}

function enableWalMode(connection: DatabaseSync): string {
  const row = connection.prepare("PRAGMA journal_mode = WAL").get() as
    | { journal_mode?: string }
    | undefined;
  return row?.journal_mode?.toLowerCase() ?? "";
}

/**
 * Checks `schema_versions` using read-only queries before running mutating PRAGMAs so an older
 * daemon never alters page 1 or creates WAL sidecars on a newer database.
 */
function assertCompatibleSchema(input: {
  connection: DatabaseSync;
  path: string;
  modules: readonly SchemaModule[];
}): void {
  const hasVersionsTable = input.connection
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_versions'")
    .get();
  if (!hasVersionsTable) return;
  const statement = input.connection.prepare(
    "SELECT version, min_reader_version FROM schema_versions WHERE module = ?",
  );
  for (const module of input.modules) {
    const stored = statement.get(module.name) as StoredVersion | undefined;
    if (stored && stored.min_reader_version > module.migrations.length) {
      throw new DatabaseSchemaTooNewError(
        input.path,
        module.name,
        stored.min_reader_version,
        module.migrations.length,
      );
    }
  }
}

function loadSqlite(): typeof import("node:sqlite") {
  // Loaded on open, not imported: Node 22 warns that the module is experimental when it loads, and
  // CLI commands import this package without opening a database.
  // Node before 20.16 has no getBuiltinModule; the engines field does not stop a global install.
  const sqlite =
    typeof process.getBuiltinModule === "function"
      ? process.getBuiltinModule("node:sqlite")
      : undefined;
  if (!sqlite) {
    throw new Error(`node:sqlite is unavailable in Node ${process.versions.node}; use >= 22.16`);
  }
  return sqlite;
}

/** Node 22.13 has node:sqlite without `isTransaction`, which rollback needs. */
function assertSupported(connection: DatabaseSync): void {
  if (typeof connection.isTransaction !== "boolean") {
    throw new Error(`node:sqlite in Node ${process.versions.node} is too old; use >= 22.16`);
  }
}

function migrate(input: {
  database: DaemonDatabase;
  file: string;
  modules: readonly SchemaModule[];
}): void {
  input.database.write((sql) => {
    sql.exec(
      "CREATE TABLE IF NOT EXISTS schema_versions (" +
        "module TEXT PRIMARY KEY, version INTEGER NOT NULL, min_reader_version INTEGER NOT NULL)",
    );
    const names = new Set<string>();
    for (const module of input.modules) {
      if (names.has(module.name)) throw new Error(`Schema module '${module.name}' is listed twice`);
      names.add(module.name);
      migrateModule({ sql, file: input.file, module });
    }
  });
}

interface StoredVersion {
  version: number;
  min_reader_version: number;
}

function migrateModule(input: { sql: WriteSql; file: string; module: SchemaModule }): void {
  const { sql, file, module } = input;
  const known = module.migrations.length;
  const stored = sql.get<StoredVersion>(
    "SELECT version, min_reader_version FROM schema_versions WHERE module = ?",
    module.name,
  );
  if (stored && stored.min_reader_version > known) {
    throw new DatabaseSchemaTooNewError(file, module.name, stored.min_reader_version, known);
  }
  const from = stored?.version ?? 0;
  if (from >= known) return;
  // The first migration creates the store, so no daemon that predates it can read the store.
  let minReaderVersion = Math.max(stored?.min_reader_version ?? 0, 1);
  for (let index = from; index < known; index++) {
    const migration = module.migrations[index];
    migration.up(sql);
    if (migration.breaking) minReaderVersion = index + 1;
  }
  sql.run(
    "INSERT INTO schema_versions (module, version, min_reader_version) VALUES (?, ?, ?) " +
      "ON CONFLICT (module) DO UPDATE SET version = excluded.version, " +
      "min_reader_version = excluded.min_reader_version",
    module.name,
    known,
    minReaderVersion,
  );
}

type TransactionState = "none" | "read" | "write";

/** Who checkpoints the WAL: SQLite on each commit, a worker not yet started, or the worker. */
type CheckpointerState =
  | { kind: "on_thread" }
  | { kind: "pending"; path: string }
  | { kind: "worker"; worker: WalCheckpointer };

interface OpenIteration {
  close(): void;
}

interface PreparedStatement {
  statement: StatementSync;
  cached: boolean;
}

interface IterateInput {
  sql: string;
  prepared: StatementSync;
  cached: boolean;
  params: SqlValue[];
  iterations: Set<OpenIteration>;
  assertValid: () => void;
}

export class SqliteDaemonDatabase implements DaemonDatabase {
  private state: TransactionState = "none";
  private savepoints = 0;
  private closed = false;
  private dirty = false;
  private readonly statements = new Map<string, StatementSync>();
  private readonly iterating = new Set<StatementSync>();
  private checkpointer: CheckpointerState = { kind: "on_thread" };

  constructor(
    private readonly connection: DatabaseSync,
    private readonly logger: Logger,
  ) {}

  write<T>(fn: (sql: WriteSql) => T): T {
    this.assertOpen();
    if (this.state === "read") throw new Error("Cannot write inside a read transaction");
    if (this.state === "write") return this.savepoint(fn);
    return this.transaction("write", "BEGIN IMMEDIATE", fn);
  }

  read<T>(fn: (sql: ReadSql) => T): T {
    this.assertOpen();
    if (this.state !== "none") return this.scoped(fn);
    return this.transaction("read", "BEGIN", fn);
  }

  /**
   * Moves WAL checkpoints to a worker thread, started by the first committed write, so a
   * read-only open starts no thread. Keeps a writer auto-checkpoint backstop so a stalled or
   * outpaced worker cannot grow the WAL unboundedly.
   */
  checkpointOffThread(file: string): void {
    this.connection.exec(`PRAGMA wal_autocheckpoint = ${OFF_THREAD_AUTOCHECKPOINT_BACKSTOP_PAGES}`);
    this.checkpointer = { kind: "pending", path: file };
  }

  close(): void {
    if (this.closed) return;
    if (this.state !== "none") throw new Error("Cannot close the database inside a transaction");
    this.closed = true;
    if (this.checkpointer.kind === "worker" && !this.checkpointer.worker.stop()) {
      this.logger.warn("Database WAL checkpointer did not stop before close");
    }
    if (this.dirty) {
      try {
        this.connection.exec("PRAGMA incremental_vacuum(256)");
      } catch (error) {
        this.logger.debug({ err: error }, "Database incremental vacuum skipped before close");
      }
    }
    try {
      const result = this.connection.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as
        | { busy: number }
        | undefined;
      if (result?.busy) this.logger.warn("Database WAL checkpoint was blocked by another reader");
    } catch (error) {
      this.logger.warn({ err: error }, "Database WAL checkpoint failed before close");
    }
    this.statements.clear();
    this.connection.close();
  }

  private transaction<T>(state: TransactionState, begin: string, fn: (sql: WriteSql) => T): T {
    this.connection.exec(begin);
    this.state = state;
    try {
      const result = this.scoped(fn);
      this.connection.exec("COMMIT");
      if (state === "write") {
        this.dirty = true;
        this.startPendingCheckpointer();
      }
      return result;
    } catch (error) {
      if (this.connection.isTransaction) this.connection.exec("ROLLBACK");
      throw error;
    } finally {
      this.state = "none";
    }
  }

  private savepoint<T>(fn: (sql: WriteSql) => T): T {
    const name = `paseo_${++this.savepoints}`;
    this.connection.exec(`SAVEPOINT ${name}`);
    try {
      const result = this.scoped(fn);
      this.connection.exec(`RELEASE ${name}`);
      return result;
    } catch (error) {
      if (this.connection.isTransaction) {
        this.connection.exec(`ROLLBACK TO ${name}`);
        this.connection.exec(`RELEASE ${name}`);
      }
      throw error;
    } finally {
      this.savepoints--;
    }
  }

  /** Runs `fn` with a handle that stops working, and closes its iterations, when `fn` returns. */
  private scoped<T>(fn: (sql: WriteSql) => T): T {
    let valid = true;
    const iterations = new Set<OpenIteration>();
    const assertValid = () => {
      if (!valid) throw new Error("A database handle was used after its transaction ended");
    };
    const execute = <R>(input: {
      sql: string;
      params: readonly SqlValue[];
      run: (prepared: StatementSync) => R;
    }): R => {
      assertValid();
      const { statement, cached } = this.prepareStatement({ sql: input.sql, params: input.params });
      try {
        return input.run(statement);
      } catch (error) {
        if (cached) this.evictStatement({ sql: input.sql, statement });
        throw error;
      }
    };
    const handle: WriteSql = {
      get: <R>(sql: string, ...params: SqlValue[]) =>
        execute({ sql, params, run: (prepared) => prepared.get(...params) as R | undefined }),
      all: <R>(sql: string, ...params: SqlValue[]) =>
        execute({ sql, params, run: (prepared) => prepared.all(...params) as R[] }),
      iterate: <R>(sql: string, ...params: SqlValue[]) => {
        assertValid();
        const { statement, cached } = this.prepareStatement({ sql, params });
        return this.iterate<R>({
          sql,
          prepared: statement,
          cached,
          params,
          iterations,
          assertValid,
        });
      },
      run: (sql: string, ...params: SqlValue[]) =>
        execute({
          sql,
          params,
          run: (prepared) => ({ changes: Number(prepared.run(...params).changes) }),
        }),
      exec: (sql: string) => {
        assertValid();
        this.connection.exec(sql);
      },
    };
    try {
      const result = fn(handle);
      if (isThenable(result)) {
        throw new Error("A database transaction callback must be synchronous");
      }
      return result;
    } finally {
      valid = false;
      for (const iteration of iterations) iteration.close();
    }
  }

  private iterate<R>(input: IterateInput): Iterable<R> {
    const { sql, prepared, cached, params, iterations, assertValid } = input;
    let rows: ReturnType<StatementSync["iterate"]>;
    try {
      rows = prepared.iterate(...params);
    } catch (error) {
      if (cached) this.evictStatement({ sql, statement: prepared });
      throw error;
    }
    let done = false;
    const iteration: OpenIteration = {
      close: () => {
        if (done) return;
        done = true;
        this.iterating.delete(prepared);
        iterations.delete(iteration);
        rows.return?.();
      },
    };
    this.iterating.add(prepared);
    iterations.add(iteration);
    const iterator: Iterator<R> = {
      next: () => {
        assertValid();
        if (done) return { done: true, value: undefined };
        try {
          const next = rows.next();
          if (next.done) iteration.close();
          return next.done
            ? { done: true, value: undefined }
            : { done: false, value: next.value as R };
        } catch (error) {
          if (cached) this.evictStatement({ sql, statement: prepared });
          try {
            iteration.close();
          } catch {
            // Preserve the execution error from rows.next().
          }
          throw error;
        }
      },
      return: () => {
        iteration.close();
        return { done: true, value: undefined };
      },
    };
    return { [Symbol.iterator]: () => iterator };
  }

  /** Runs after a write commits, so it never throws: the write has already happened. */
  private startPendingCheckpointer(): void {
    if (this.checkpointer.kind !== "pending") return;
    try {
      const worker = new WalCheckpointer({
        path: this.checkpointer.path,
        logger: this.logger,
        onExit: () => this.checkpointOnThread(),
        busyTimeoutMs: BUSY_TIMEOUT_MS,
      });
      this.checkpointer = { kind: "worker", worker };
    } catch (error) {
      this.logger.warn({ err: error }, "Database WAL checkpointer did not start");
      this.checkpointOnThread();
    }
  }

  /**
   * The worker ended on its own: let SQLite checkpoint again, so the WAL stays bounded. Runs from
   * the worker's exit event, where a throw would be an uncaught exception that ends the daemon.
   */
  private checkpointOnThread(): void {
    if (this.closed) return;
    this.logger.warn("Database WAL checkpointer exited; checkpointing on the daemon thread");
    this.checkpointer = { kind: "on_thread" };
    try {
      this.connection.exec(`PRAGMA wal_autocheckpoint = ${SQLITE_DEFAULT_AUTOCHECKPOINT_PAGES}`);
    } catch (error) {
      this.logger.warn({ err: error }, "Database could not resume its own WAL checkpoints");
    }
  }

  private prepareStatement(input: { sql: string; params: readonly SqlValue[] }): PreparedStatement {
    // node:sqlite has no clearBindings(); bypass the cache when bound buffers exceed 64 KiB so
    // cached statements do not pin large payloads in native memory indefinitely.
    if (exceedsStatementCacheParamBudget(input.params)) {
      return { statement: this.connection.prepare(input.sql), cached: false };
    }
    const existing = this.statements.get(input.sql);
    if (existing) {
      if (this.iterating.has(existing)) {
        throw new Error(`A statement is already iterating: ${input.sql}`);
      }
      this.statements.delete(input.sql);
      this.statements.set(input.sql, existing);
      return { statement: existing, cached: true };
    }
    const prepared = this.connection.prepare(input.sql);
    if (
      this.statements.size >= STATEMENT_CACHE_MAX_ENTRIES &&
      !this.evictLeastRecentlyUsedStatement()
    ) {
      return { statement: prepared, cached: false };
    }
    this.statements.set(input.sql, prepared);
    return { statement: prepared, cached: true };
  }

  private evictLeastRecentlyUsedStatement(): boolean {
    for (const [oldestSql, oldestStatement] of this.statements) {
      if (this.iterating.has(oldestStatement)) continue;
      this.statements.delete(oldestSql);
      return true;
    }
    return false;
  }

  private evictStatement(input: { sql: string; statement: StatementSync }): void {
    if (this.statements.get(input.sql) === input.statement) {
      this.statements.delete(input.sql);
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new DatabaseClosedError();
  }
}

function exceedsStatementCacheParamBudget(params: readonly SqlValue[]): boolean {
  let maxPossibleBytes = 0;
  for (const param of params) {
    if (typeof param === "string") {
      if (param.length > STATEMENT_CACHE_MAX_PARAM_BYTES) return true;
      maxPossibleBytes += param.length * 3;
    } else if (ArrayBuffer.isView(param)) {
      if (param.byteLength > STATEMENT_CACHE_MAX_PARAM_BYTES) return true;
      maxPossibleBytes += param.byteLength;
    }
  }
  if (maxPossibleBytes <= STATEMENT_CACHE_MAX_PARAM_BYTES) return false;
  let exactBytes = 0;
  for (const param of params) {
    if (typeof param === "string") {
      exactBytes += Buffer.byteLength(param, "utf8");
    } else if (ArrayBuffer.isView(param)) {
      exactBytes += param.byteLength;
    }
    if (exactBytes > STATEMENT_CACHE_MAX_PARAM_BYTES) return true;
  }
  return false;
}

function isThenable(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
