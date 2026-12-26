import { createHostMutationTracker, createScopedCounter } from "./host-mutation-tracker";
import type {
  ReplicaHostIndex,
  ReplicaRow,
  ReplicaRowChanges,
  ReplicaRowSize,
  ReplicaRowStore,
} from "./row-store";

export type SqliteValue = string | number | null;

export interface ReplicaSqliteTransaction {
  exec(sql: string): Promise<void>;
  run(sql: string, params?: readonly SqliteValue[]): Promise<void>;
  all<Row>(sql: string, params?: readonly SqliteValue[]): Promise<Row[]>;
}

export interface ReplicaSqliteConnection extends ReplicaSqliteTransaction {
  allSync?<Row>(sql: string, params?: readonly SqliteValue[]): Row[];
  /** True when `allSync` runs on a WAL reader safe alongside non-destructive async writes. */
  supportsConcurrentReads?: boolean;
  transaction(operation: (connection: ReplicaSqliteTransaction) => Promise<void>): Promise<void>;
  close?(): Promise<void>;
}

export interface ReplicaSqliteDriver {
  open(): Promise<ReplicaSqliteConnection>;
}

const CREATE_ROWS_SQL = `
  CREATE TABLE IF NOT EXISTS rows (
    server_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    id TEXT NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (server_id, kind, id)
  )
`;

const CREATE_META_SQL = `
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL
  )
`;

// COMPAT(replicaRowKindCheck): added in v0.22.5, remove after 2027-06-24 together with a schema
// version bump. Tables created before then list the row kinds they accept and reject every new one.
// Rebuilding keeps their rows, which a version bump would drop.
async function dropRowKindCheck(connection: ReplicaSqliteConnection): Promise<void> {
  const [table] = await connection.all<{ sql: string }>(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'rows'",
  );
  if (!table?.sql.includes("CHECK")) return;
  await connection.transaction(async (transaction) => {
    await transaction.exec("ALTER TABLE rows RENAME TO checked_rows");
    await transaction.exec(CREATE_ROWS_SQL);
    await transaction.exec(
      `INSERT INTO rows (server_id, kind, id, payload)
       SELECT server_id, kind, id, payload FROM checked_rows`,
    );
    await transaction.exec("DROP TABLE checked_rows");
  });
}

interface StoredMeta {
  value: string;
}

interface StoredRowSize {
  server_id: string;
  kind: ReplicaRow["kind"];
  id: string;
  bytes: number;
}

interface StoredRow {
  server_id: string;
  kind: ReplicaRow["kind"];
  id: string;
  payload: string;
}

function buildReadQuery(
  serverId: string,
  kinds: readonly ReplicaRow["kind"][],
  ids?: readonly string[],
): { sql: string; params: SqliteValue[] } {
  const placeholders = kinds.map(() => "?").join(", ");
  const idClause = ids ? ` AND id IN (${ids.map(() => "?").join(", ")})` : "";
  return {
    sql: `SELECT server_id, kind, id, payload FROM rows
       WHERE server_id = ? AND kind IN (${placeholders})${idClause}
       ORDER BY kind, id`,
    params: [serverId, ...kinds, ...(ids ?? [])],
  };
}

function mapStoredRow(row: StoredRow): ReplicaRow {
  return {
    serverId: row.server_id,
    kind: row.kind,
    id: row.id,
    payload: row.payload,
  };
}

export function createSqliteReplicaRowStore(
  driver: ReplicaSqliteDriver,
  schemaVersion: number,
): ReplicaRowStore {
  let connection: ReplicaSqliteConnection | null = null;
  let opening: Promise<void> | null = null;
  const activeApplies = createScopedCounter();
  const activeClears = createScopedCounter();
  const hostMutations = createHostMutationTracker();

  function getConnection(): ReplicaSqliteConnection {
    if (!connection) {
      throw new Error("Replica row store has not been opened");
    }
    return connection;
  }

  async function open(): Promise<void> {
    opening ??= (async () => {
      const openedConnection = await driver.open();
      try {
        await openedConnection.exec(CREATE_META_SQL);
        const storedMeta = await openedConnection.all<StoredMeta>(
          "SELECT value FROM meta WHERE key = ?",
          ["schema_version"],
        );

        if (storedMeta[0]?.value !== String(schemaVersion)) {
          await openedConnection.transaction(async (transaction) => {
            await transaction.exec("DROP TABLE IF EXISTS rows");
            await transaction.exec(CREATE_ROWS_SQL);
            await transaction.run("DELETE FROM meta");
            await transaction.run("INSERT INTO meta (key, value) VALUES (?, ?)", [
              "schema_version",
              String(schemaVersion),
            ]);
          });
        } else {
          await openedConnection.exec(CREATE_ROWS_SQL);
          await dropRowKindCheck(openedConnection);
        }
      } catch (error) {
        await openedConnection.close?.().catch(() => undefined);
        throw error;
      }

      connection = openedConnection;
    })();

    try {
      await opening;
    } catch (error) {
      opening = null;
      throw error;
    }
  }

  async function close(): Promise<void> {
    const pendingOpen = opening;
    opening = null;
    if (pendingOpen) {
      await pendingOpen.catch(() => undefined);
    }
    const active = connection;
    connection = null;
    await active?.close?.();
  }

  async function readIndex(): Promise<ReplicaHostIndex[]> {
    // The database stores text as UTF-8, so the blob length is the payload's UTF-8 size.
    const storedRows = await getConnection().all<StoredRowSize>(
      `SELECT server_id, kind, id, length(CAST(payload AS BLOB)) AS bytes FROM rows
       ORDER BY server_id, kind, id`,
    );
    const hosts = new Map<string, ReplicaRowSize[]>();
    for (const storedRow of storedRows) {
      const rows = hosts.get(storedRow.server_id) ?? [];
      rows.push({
        serverId: storedRow.server_id,
        kind: storedRow.kind,
        id: storedRow.id,
        bytes: storedRow.bytes,
      });
      hosts.set(storedRow.server_id, rows);
    }
    return Array.from(hosts, ([serverId, rows]) => ({ serverId, rows }));
  }

  async function read(
    serverId: string,
    kinds: readonly ReplicaRow["kind"][],
    ids?: readonly string[],
  ): Promise<ReplicaRow[]> {
    if (kinds.length === 0 || ids?.length === 0) return [];
    const { sql, params } = buildReadQuery(serverId, kinds, ids);
    const storedRows = await getConnection().all<StoredRow>(sql, params);
    return storedRows.map(mapStoredRow);
  }

  function readSync(
    serverId: string,
    kinds: readonly ReplicaRow["kind"][],
    ids?: readonly string[],
  ): ReplicaRow[] | undefined {
    if (
      !connection?.allSync ||
      activeClears.isActive() ||
      hostMutations.has(serverId) ||
      (!connection.supportsConcurrentReads && activeApplies.isActive())
    ) {
      return undefined;
    }
    if (kinds.length === 0 || ids?.length === 0) return [];
    const { sql, params } = buildReadQuery(serverId, kinds, ids);
    try {
      return connection.allSync<StoredRow>(sql, params).map(mapStoredRow);
    } catch {
      return undefined;
    }
  }

  async function apply(changes: ReplicaRowChanges): Promise<void> {
    await activeApplies.track(() =>
      getConnection().transaction(async (transaction) => {
        for (const key of changes.deletes) {
          await transaction.run("DELETE FROM rows WHERE server_id = ? AND kind = ? AND id = ?", [
            key.serverId,
            key.kind,
            key.id,
          ]);
        }
        for (const row of changes.upserts) {
          await transaction.run(
            `INSERT INTO rows (server_id, kind, id, payload) VALUES (?, ?, ?, ?)
             ON CONFLICT (server_id, kind, id) DO UPDATE SET payload = excluded.payload`,
            [row.serverId, row.kind, row.id, row.payload],
          );
        }
      }),
    );
  }

  async function deleteHost(serverId: string): Promise<void> {
    await hostMutations.track([serverId], () =>
      getConnection().run("DELETE FROM rows WHERE server_id = ?", [serverId]),
    );
  }

  async function renameHost(oldServerId: string, newServerId: string): Promise<void> {
    if (oldServerId === newServerId) return;
    await hostMutations.track([oldServerId, newServerId], () =>
      getConnection().transaction(async (transaction) => {
        await transaction.run(
          `INSERT INTO rows (server_id, kind, id, payload)
           SELECT ?, kind, id, payload FROM rows WHERE server_id = ?
           ON CONFLICT (server_id, kind, id) DO UPDATE SET payload = excluded.payload`,
          [newServerId, oldServerId],
        );
        await transaction.run("DELETE FROM rows WHERE server_id = ?", [oldServerId]);
      }),
    );
  }

  async function clear(): Promise<void> {
    await activeClears.track(() => getConnection().run("DELETE FROM rows"));
  }

  return { open, read, readSync, readIndex, apply, deleteHost, renameHost, clear, close };
}
