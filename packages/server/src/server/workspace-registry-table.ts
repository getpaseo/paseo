import { z } from "zod";

import type { DaemonDatabase, SchemaModule, SqlValue, WriteSql } from "./database/index.js";
import {
  PersistedWorkspaceRecordSchema,
  type ArchivedWorkspaceQuery,
  type PersistedWorkspaceRecord,
  type WorkspaceDirectoryEntry,
} from "./workspace-registry.js";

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
  /** `pending` until the imported files are renamed and the tombstone is written. */
  legacyFiles: z.enum(["none", "pending", "retired"]),
});

export type LegacyImport = z.infer<typeof LegacyImportSchema>;

interface RecordRow {
  record_json: string;
}

interface DirectoryRow {
  workspace_id: string;
  project_id: string | null;
  cwd: string;
  worktree_root: string | null;
  archived_at: string | null;
}

/**
 * Workspace records as rows of `paseo.db`. `record_json` holds the whole record; the other columns
 * repeat what SQL filters and orders by. Lists come back in the order records were first written,
 * except the archived one.
 */
export class WorkspaceRegistryTable {
  constructor(private readonly database: DaemonDatabase) {}

  get(workspaceId: string): PersistedWorkspaceRecord | null {
    const json = this.getStoredJson(workspaceId);
    return json === null ? null : parseRecord(json);
  }

  getStoredJson(workspaceId: string): string | null {
    return this.database.read((sql) => {
      const row = sql.get<RecordRow>(
        "SELECT record_json FROM workspaces WHERE workspace_id = ?",
        workspaceId,
      );
      return row?.record_json ?? null;
    });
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
        "WHERE json_extract(record_json, '$.labels') IS NOT NULL ORDER BY rowid",
    );
  }

  /** Rows whose `cwd` or `worktreeRoot` is one of `keys`, ignoring ASCII case. */
  readByDirectoryKeys(keys: readonly string[]): PersistedWorkspaceRecord[] {
    const list = JSON.stringify(keys);
    return this.readRecords(
      "SELECT record_json FROM workspaces " +
        "WHERE LOWER(json_extract(record_json, '$.cwd')) IN (SELECT value FROM json_each(?)) " +
        "OR LOWER(json_extract(record_json, '$.worktreeRoot')) IN (SELECT value FROM json_each(?)) " +
        "ORDER BY +rowid",
      list,
      list,
    );
  }

  readArchived({ background, before, limit }: ArchivedWorkspaceQuery): PersistedWorkspaceRecord[] {
    const conditions = ["archived_at IS NOT NULL"];
    const params: SqlValue[] = [];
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
    return this.readRecords(
      `SELECT record_json FROM workspaces WHERE ${conditions.join(" AND ")} ` +
        "ORDER BY archived_at DESC, workspace_id ASC LIMIT ?",
      ...params,
    );
  }

  readDirectories(): WorkspaceDirectoryEntry[] {
    const rows = this.database.read((sql) =>
      sql.all<DirectoryRow>(
        "SELECT workspace_id, project_id, json_extract(record_json, '$.cwd') AS cwd, " +
          "json_extract(record_json, '$.worktreeRoot') AS worktree_root, archived_at " +
          "FROM workspaces ORDER BY rowid",
      ),
    );
    return rows.map((row) => ({
      workspaceId: row.workspace_id,
      projectId: row.project_id,
      cwd: row.cwd,
      worktreeRoot: row.worktree_root,
      archivedAt: row.archived_at,
    }));
  }

  count(): number {
    return this.database.read(
      (sql) => sql.get<{ count: number }>("SELECT COUNT(*) AS count FROM workspaces")?.count ?? 0,
    );
  }

  write(records: readonly PersistedWorkspaceRecord[]): void {
    this.database.write((sql) => upsertRows(sql, records));
  }

  delete(workspaceId: string): void {
    this.database.write((sql) => {
      sql.run("DELETE FROM workspaces WHERE workspace_id = ?", workspaceId);
    });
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

  private readRecords(query: string, ...params: SqlValue[]): PersistedWorkspaceRecord[] {
    return this.database
      .read((sql) => sql.all<RecordRow>(query, ...params))
      .map((row) => parseRecord(row.record_json));
  }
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
      JSON.stringify(record),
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
