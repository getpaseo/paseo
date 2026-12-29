import { z } from "zod";

import { areEquivalentPaths } from "../utils/path.js";
import type { DaemonDatabase, SchemaModule, SqlValue, WriteSql } from "./database/index.js";
import {
  compareWorkspaceAge,
  PersistedWorkspaceRecordSchema,
  type ArchivedWorkspaceQuery,
  type ArchivedWorkspaceRecord,
  type PersistedWorkspaceRecord,
  type WorkspaceIdFilter,
  type WorkspaceListMetadata,
} from "./workspace-registry.js";
import { WorkspaceDirectoryKeys } from "./workspace-directory-keys.js";

// The `*_legacy_*_lower` indexes serve directory lookups and can be dropped once workspaces stop
// being found by their directory. `LOWER` folds ASCII only.
const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS workspaces (
  workspace_id TEXT PRIMARY KEY,
  project_id TEXT,
  background INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  record_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspace_registry_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_workspaces_active
  ON workspaces (workspace_id)
  WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_workspaces_archived_all
  ON workspaces (archived_at DESC, workspace_id ASC)
  WHERE archived_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_workspaces_archived_visibility
  ON workspaces (background, archived_at DESC, workspace_id ASC)
  WHERE archived_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_workspaces_untrusted
  ON workspaces (workspace_id)
  WHERE json_extract(record_json, '$.untrustedSource') IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_workspaces_labeled
  ON workspaces (workspace_id)
  WHERE json_extract(record_json, '$.labels') IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_workspaces_legacy_cwd_lower
  ON workspaces (LOWER(json_extract(record_json, '$.cwd')));

CREATE INDEX IF NOT EXISTS idx_workspaces_legacy_worktree_root_lower
  ON workspaces (LOWER(json_extract(record_json, '$.worktreeRoot')));
`;

export const workspaceRegistrySchema: SchemaModule = {
  name: "workspaces",
  migrations: [{ up: (sql) => sql.exec(SCHEMA_V1) }],
};

const LEGACY_IMPORT_KEY = "legacy_json_import_v1";

const LegacyImportSchema = z.object({
  importedCount: z.number(),
  /** `pending` until any imported files are renamed and the tombstone is written. */
  legacyFiles: z.enum(["pending", "retired"]),
});

export type LegacyImport = z.infer<typeof LegacyImportSchema>;

interface MetadataRow {
  workspace_id: string;
  project_id: string | null;
  background: number;
  archived_at: string | null;
}

interface ArchivedRow {
  workspace_id: string;
  project_id: string | null;
  background: number;
  archived_at: string;
  display_name: string;
  title: string | null;
  branch: string | null;
}

interface RecordRow {
  record_json: string;
}

interface PlacedRow {
  workspaceId: string;
  createdAt: string;
  cwd: string;
  worktreeRoot: string | null;
}

/**
 * Workspace records as rows of `paseo.db`. `record_json` holds the whole record; the other columns
 * repeat what SQL filters and orders by. Lists come back in the order records were first written,
 * except the archived one.
 */
export class WorkspaceRegistryTable {
  /** Records written by `writeUnshown` and not yet shown, as they were before. */
  private readonly unshown = new Map<string, PersistedWorkspaceRecord>();
  private readonly directoryKeys = new WorkspaceDirectoryKeys(() => this.readStoredPaths());

  constructor(private readonly database: DaemonDatabase) {}

  get(workspaceId: string): PersistedWorkspaceRecord | null {
    const unshown = this.unshown.get(workspaceId);
    if (unshown) return unshown;
    const [record] = this.readRecords(
      "SELECT record_json FROM workspaces WHERE workspace_id = ?",
      workspaceId,
    );
    return record ?? null;
  }

  has(workspaceId: string): boolean {
    return this.database.read(
      (sql) =>
        sql.get("SELECT 1 FROM workspaces WHERE workspace_id = ?", workspaceId) !== undefined,
    );
  }

  // `+rowid` keeps SQLite on the partial index instead of walking the whole table in rowid order.
  readActive(): PersistedWorkspaceRecord[] {
    return this.readRecords(
      "SELECT record_json FROM workspaces WHERE archived_at IS NULL ORDER BY +rowid",
    );
  }

  readUntrusted(): PersistedWorkspaceRecord[] {
    return this.readRecords(
      "SELECT record_json FROM workspaces " +
        "WHERE json_extract(record_json, '$.untrustedSource') IS NOT NULL ORDER BY +rowid",
    );
  }

  readAll(): PersistedWorkspaceRecord[] {
    return this.readRecords("SELECT record_json FROM workspaces ORDER BY rowid");
  }

  readLabeled(): PersistedWorkspaceRecord[] {
    return this.readRecords(
      "SELECT record_json FROM workspaces " +
        "WHERE json_extract(record_json, '$.labels') IS NOT NULL ORDER BY +rowid",
    );
  }

  /** Records saved at a spelling of one of `directories`. Links are not followed. */
  readByDirectories(directories: readonly string[]): PersistedWorkspaceRecord[] {
    return this.readNearDirectories(directories).filter((record) =>
      directories.some(
        (directory) =>
          areEquivalentPaths(record.cwd, directory) ||
          (record.worktreeRoot !== null && areEquivalentPaths(record.worktreeRoot, directory)),
      ),
    );
  }

  /**
   * Every record that may be at one of `directories`: also through a link, or differing in case.
   * `oldestPerPlace` keeps the oldest of the records sharing a `cwd` and `worktreeRoot`, so a
   * directory with a long history costs no more than one with a short one.
   */
  readNearDirectories(
    directories: readonly string[],
    options: { oldestPerPlace?: boolean } = {},
  ): PersistedWorkspaceRecord[] {
    const keys = JSON.stringify(this.directoryKeys.keysFor(directories));
    const where =
      "WHERE LOWER(json_extract(record_json, '$.cwd')) IN (SELECT value FROM json_each(?)) " +
      "OR LOWER(json_extract(record_json, '$.worktreeRoot')) IN (SELECT value FROM json_each(?))";
    if (!options.oldestPerPlace) {
      return this.readRecords(
        `SELECT record_json FROM workspaces ${where} ORDER BY +rowid`,
        keys,
        keys,
      );
    }
    return this.readRecords(
      "SELECT record_json FROM workspaces " +
        "WHERE workspace_id IN (SELECT value FROM json_each(?)) ORDER BY +rowid",
      JSON.stringify(this.readOldestPerPlace(where, keys)),
    );
  }

  /** The ids of the oldest record at each `cwd` and `worktreeRoot`, without loading the rest. */
  private readOldestPerPlace(where: string, keys: string): string[] {
    const rows = this.database.read((sql) =>
      sql.all<PlacedRow>(
        "SELECT workspace_id AS workspaceId, created_at AS createdAt, " +
          "json_extract(record_json, '$.cwd') AS cwd, " +
          "json_extract(record_json, '$.worktreeRoot') AS worktreeRoot " +
          `FROM workspaces ${where}`,
        keys,
        keys,
      ),
    );
    const oldest = new Map<string, PlacedRow>();
    for (const row of rows) {
      const place = JSON.stringify([row.cwd, row.worktreeRoot]);
      const held = oldest.get(place);
      if (!held || compareWorkspaceAge(row, held) < 0) oldest.set(place, row);
    }
    return Array.from(oldest.values(), (row) => row.workspaceId);
  }

  readArchived(query: ArchivedWorkspaceQuery): ArchivedWorkspaceRecord[] {
    const { background, workspaceId, before, limit } = query;
    const conditions = ["archived_at IS NOT NULL"];
    const params: SqlValue[] = [];
    if (workspaceId !== undefined) {
      conditions.push("workspace_id = ?");
      params.push(workspaceId);
    }
    if (background !== undefined) {
      conditions.push("background = ?");
      params.push(background ? 1 : 0);
    }
    if (before) {
      // The leading bound lets the index seek to the cursor instead of scanning up to it.
      conditions.push("archived_at <= ? AND (archived_at < ? OR workspace_id > ?)");
      params.push(before.archivedAt, before.archivedAt, before.workspaceId);
    }
    params.push(limit);
    // Search walks every archive, so this takes the names out in SQL instead of parsing records.
    const rows = this.database.read((sql) =>
      sql.all<ArchivedRow>(
        "SELECT workspace_id, project_id, background, archived_at, " +
          "json_extract(record_json, '$.displayName') AS display_name, " +
          "json_extract(record_json, '$.title') AS title, " +
          "json_extract(record_json, '$.branch') AS branch " +
          `FROM workspaces WHERE ${conditions.join(" AND ")} ` +
          "ORDER BY archived_at DESC, workspace_id ASC LIMIT ?",
        ...params,
      ),
    );
    return rows.map((row) => ({
      workspaceId: row.workspace_id,
      projectId: row.project_id,
      displayName: row.display_name,
      title: row.title,
      branch: row.branch,
      background: row.background === 1,
      archivedAt: row.archived_at,
    }));
  }

  /** Reads column-only metadata for `workspaceIds` without touching `record_json`. */
  readMetadataByIds(workspaceIds: readonly string[]): Map<string, WorkspaceListMetadata> {
    if (workspaceIds.length === 0) return new Map();
    const uniqueIds = Array.from(new Set(workspaceIds));
    const rows = this.database.read((sql) =>
      uniqueIds.length === 1
        ? sql.all<MetadataRow>(
            "SELECT workspace_id, project_id, background, archived_at " +
              "FROM workspaces WHERE workspace_id = ?",
            uniqueIds[0]!,
          )
        : sql.all<MetadataRow>(
            "SELECT workspace_id, project_id, background, archived_at " +
              "FROM workspaces WHERE workspace_id IN (SELECT value FROM json_each(?))",
            JSON.stringify(uniqueIds),
          ),
    );
    return new Map(
      rows.map((row) => [
        row.workspace_id,
        {
          workspaceId: row.workspace_id,
          projectId: row.project_id,
          background: row.background === 1,
          archivedAt: row.archived_at,
        },
      ]),
    );
  }

  /** Lists workspace IDs matching column-only filters without touching `record_json`. */
  readWorkspaceIdsByFilter(filter: WorkspaceIdFilter): string[] {
    if (filter.projectIds !== undefined && filter.projectIds.length === 0) return [];
    if (filter.projectIds !== undefined && filter.projectlessOnly) return [];

    const conditions: string[] = [];
    const params: SqlValue[] = [];
    if (filter.projectIds !== undefined) {
      const uniqueProjectIds = Array.from(new Set(filter.projectIds));
      if (uniqueProjectIds.length === 1) {
        conditions.push("project_id = ?");
        params.push(uniqueProjectIds[0]!);
      } else {
        conditions.push("project_id IN (SELECT value FROM json_each(?))");
        params.push(JSON.stringify(uniqueProjectIds));
      }
    }
    if (filter.projectlessOnly) {
      conditions.push("project_id IS NULL");
    }
    if (filter.backgroundOnly) {
      conditions.push("background = 1");
    }
    const where = conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";
    return this.database
      .read((sql) =>
        sql.all<{ workspace_id: string }>(
          `SELECT workspace_id FROM workspaces${where} ORDER BY workspace_id ASC`,
          ...params,
        ),
      )
      .map((row) => row.workspace_id);
  }

  count(): number {
    return this.database.read(
      (sql) => sql.get<{ count: number }>("SELECT COUNT(*) AS count FROM workspaces")?.count ?? 0,
    );
  }

  write(records: readonly PersistedWorkspaceRecord[]): void {
    this.database.write((sql) => upsertRows(sql, records));
    this.directoryKeys.learn(
      records.flatMap(({ cwd, worktreeRoot }) => (worktreeRoot ? [cwd, worktreeRoot] : [cwd])),
    );
    for (const record of records) this.unshown.delete(record.workspaceId);
  }

  /**
   * Writes records while every read keeps answering with the versions before, until the returned
   * step runs or a record is written again. Only `labels` and `updatedAt` may differ: queries
   * still filter and order by what is stored.
   */
  writeUnshown(records: readonly PersistedWorkspaceRecord[]): () => void {
    for (const record of records) {
      const before = this.get(record.workspaceId);
      if (before) this.unshown.set(record.workspaceId, before);
    }
    this.database.write((sql) => upsertRows(sql, records));
    return () => {
      for (const record of records) this.unshown.delete(record.workspaceId);
    };
  }

  delete(workspaceId: string): void {
    this.database.write((sql) => {
      sql.run("DELETE FROM workspaces WHERE workspace_id = ?", workspaceId);
    });
    this.unshown.delete(workspaceId);
  }

  readLegacyImport(): LegacyImport | null {
    const row = this.database.read((sql) =>
      sql.get<{ value: string }>(
        "SELECT value FROM workspace_registry_meta WHERE key = ?",
        LEGACY_IMPORT_KEY,
      ),
    );
    return row ? LegacyImportSchema.parse(JSON.parse(row.value)) : null;
  }

  /** Writes the imported rows and the marker that stops a second import in one transaction. */
  importLegacy(records: readonly PersistedWorkspaceRecord[], marker: LegacyImport): void {
    this.database.write((sql) => {
      upsertRows(sql, records);
      writeLegacyImport(sql, marker);
    });
  }

  markLegacyImport(marker: LegacyImport): void {
    this.database.write((sql) => writeLegacyImport(sql, marker));
  }

  /** Each distinct `cwd` and `worktreeRoot`. Walks the whole table. */
  private readStoredPaths(): string[] {
    return this.database
      .read((sql) =>
        sql.all<{ path: string | null }>(
          "SELECT json_extract(record_json, '$.cwd') AS path FROM workspaces " +
            "UNION SELECT json_extract(record_json, '$.worktreeRoot') FROM workspaces",
        ),
      )
      .flatMap((row) => (row.path === null ? [] : [row.path]));
  }

  private readRecords(query: string, ...params: SqlValue[]): PersistedWorkspaceRecord[] {
    return this.database
      .read((sql) => sql.all<RecordRow>(query, ...params))
      .map((row) => {
        const record = parseRecord(row.record_json);
        return this.unshown.get(record.workspaceId) ?? record;
      });
  }
}

/** Whether writing either record would store the same row. */
export function isStoredAlike(
  left: PersistedWorkspaceRecord,
  right: PersistedWorkspaceRecord,
): boolean {
  return encodeRecord(left) === encodeRecord(right);
}

function encodeRecord(record: PersistedWorkspaceRecord): string {
  return JSON.stringify(record);
}

function parseRecord(json: string): PersistedWorkspaceRecord {
  return PersistedWorkspaceRecordSchema.parse(JSON.parse(json));
}

// Not `INSERT OR REPLACE`: replacing moves the row to a new rowid and changes the list order.
function upsertRows(sql: WriteSql, records: readonly PersistedWorkspaceRecord[]): void {
  for (const record of records) {
    sql.run(
      "INSERT INTO workspaces " +
        "(workspace_id, project_id, background, created_at, updated_at, archived_at, record_json) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (workspace_id) DO UPDATE SET project_id = excluded.project_id, " +
        "background = excluded.background, created_at = excluded.created_at, " +
        "updated_at = excluded.updated_at, archived_at = excluded.archived_at, " +
        "record_json = excluded.record_json",
      record.workspaceId,
      record.projectId,
      record.background ? 1 : 0,
      record.createdAt,
      record.updatedAt,
      record.archivedAt,
      encodeRecord(record),
    );
  }
}

function writeLegacyImport(sql: WriteSql, marker: LegacyImport): void {
  sql.run(
    "INSERT INTO workspace_registry_meta (key, value) VALUES (?, ?) " +
      "ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    LEGACY_IMPORT_KEY,
    JSON.stringify(marker),
  );
}
