import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { z } from "zod";

import type { DaemonDatabase, SchemaModule, SqlValue, WriteSql } from "../database/index.js";
import type { StoredAgentRecord } from "./agent-storage.js";
import type { DaemonAgentOwner } from "./agent-owner.js";

/** A record left in one of these was cut off mid-turn. */
const MID_TURN_STATUSES: readonly StoredAgentRecord["lastStatus"][] = ["initializing", "running"];
// The partial index over archived records repeats this list, and only serves an identical one.
const IS_MID_TURN_SQL = `last_status IN (${MID_TURN_STATUSES.map((status) => `'${status}'`).join(", ")})`;

/**
 * The agents whose provider sessions the import picker leaves out. Archived agents a user could see
 * are not among them: the picker offers those again. The partial index repeats this expression.
 */
const HOLDS_SESSIONS_SQL = "(archived_at IS NULL OR internal = 1 OR background = 1)";

/** One id a stored agent's provider session can be listed by. */
export interface HeldProviderSession {
  provider: string;
  handle: string;
  /** False for a handle that is only the session's native handle. */
  isSessionId: boolean;
}

export interface ImportHoldings {
  sessions: HeldProviderSession[];
  /** Which of the asked-about agents are archived and offered for import again. */
  restorableAgentIds: Set<string>;
}

/** The ids one persisted session is listed by. An empty native handle is not one of them. */
export function providerSessionHandles(persistence: {
  sessionId: string;
  nativeHandle?: unknown;
}): Pick<HeldProviderSession, "handle" | "isSessionId">[] {
  const { sessionId, nativeHandle } = persistence;
  const handles = [{ handle: sessionId, isSessionId: true }];
  if (typeof nativeHandle === "string" && nativeHandle !== "") {
    handles.push({ handle: nativeHandle, isSessionId: false });
  }
  return handles;
}

/** Keys the database can order stored agents by. */
export type AgentOrderKey = "created_at" | "updated_at" | "archived_at";

// The sort value in milliseconds, so it equals what `Date.parse` reads from the record.
const millisecondsSql = (seconds: string) => `CAST(round(ifnull(${seconds}, 0) * 1000) AS INTEGER)`;
const secondsSql = (column: string) => `unixepoch(${column}, 'subsec')`;
const UPDATED_AT = secondsSql("updated_at");
const LAST_ACTIVITY_AT = secondsSql("last_activity_at");
const ORDER_EXPRESSIONS: Record<AgentOrderKey, string> = {
  created_at: millisecondsSql(secondsSql("created_at")),
  // The later of the two, as `resolveStoredAgentUpdatedAt` picks. The history index repeats this
  // expression, and SQLite only uses it for an identical one.
  updated_at: millisecondsSql(
    `max(ifnull(${UPDATED_AT}, ${LAST_ACTIVITY_AT}), ifnull(${LAST_ACTIVITY_AT}, ${UPDATED_AT}))`,
  ),
  archived_at: millisecondsSql(secondsSql("archived_at")),
};

// The characters `String.prototype.trim` removes; SQLite's own `trim` takes only spaces.
const TRIMMED_BY_JS =
  "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a" +
  "\u2028\u2029\u202f\u205f\u3000\ufeff";

/** Columns of a record that is filed under a workspace. */
type WorkspaceAgent<Field extends keyof StoredAgentRecord> = Pick<StoredAgentRecord, Field> & {
  workspaceId: string;
};

/** What listing needs from a record before deciding to read all of it. */
export type AgentListRow = WorkspaceAgent<
  | "id"
  | "provider"
  | "title"
  | "lastStatus"
  | "internal"
  | "background"
  | "archivedAt"
  | "createdAt"
  | "updatedAt"
  | "lastActivityAt"
>;

/** What a list of a workspace's agents shows and orders them by. */
export type AgentHead = WorkspaceAgent<
  "id" | "provider" | "title" | "internal" | "background" | "createdAt" | "lastUserMessageAt"
>;

/** A place in the order. `inclusive` keeps the rows that sort there. */
export interface AgentOrderPosition {
  sortValue: number;
  inclusive: boolean;
}

/** Which agents that are not internal and have a workspace a listing takes. */
export interface AgentListQuery {
  workspaceId?: string;
  archived: "exclude" | "include" | "only";
  labels?: Record<string, string>;
  statuses?: readonly string[];
  /** Leave out agents labelled with a parent agent, as `isDelegatedAgent` reads the label. */
  excludeSubagents?: boolean;
}

/** One batch of such a listing. */
export interface AgentOrderQuery extends AgentListQuery {
  key: AgentOrderKey;
  direction: "asc" | "desc";
  from?: AgentOrderPosition;
  limit: number;
}

/** How many listed agents share what decides whether a caller may see them. */
export interface AgentCount {
  workspaceId: string;
  provider: string;
  background: boolean;
  count: number;
}

export interface AgentOrderBatch {
  rows: AgentListRow[];
  /** Where the next batch starts, or null when this one reached the end. */
  next: AgentOrderPosition | null;
}

export function isMidTurn(status: StoredAgentRecord["lastStatus"]): boolean {
  return MID_TURN_STATUSES.includes(status);
}

const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  cwd TEXT NOT NULL,
  workspace_id TEXT,
  title TEXT,
  last_status TEXT NOT NULL,
  internal INTEGER NOT NULL DEFAULT 0,
  background INTEGER NOT NULL DEFAULT 0,
  owner_daemon_id TEXT,
  owner_execution_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_activity_at TEXT,
  last_user_message_at TEXT,
  archived_at TEXT,
  record_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_provider_sessions (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  session_id TEXT NOT NULL,
  is_current INTEGER NOT NULL, -- 1 = current persistence, 0 = previousSessions
  is_session_id INTEGER NOT NULL, -- 1 = the handle's sessionId, 0 = only its nativeHandle
  PRIMARY KEY (agent_id, provider, session_id, is_current)
);

CREATE TABLE IF NOT EXISTS agent_storage_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agents_active
  ON agents (id)
  WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_agents_workspace_archived
  ON agents (workspace_id, archived_at, id)
  WHERE workspace_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_agents_missing_workspace
  ON agents (id)
  WHERE workspace_id IS NULL;

-- SQLite reads the table for any column the index lacks, the ones its WHERE fixes included.
CREATE INDEX IF NOT EXISTS idx_agents_workspace_prompt
  ON agents (workspace_id, last_user_message_at DESC, id, internal, background)
  WHERE workspace_id IS NOT NULL
    AND internal = 0
    AND background = 0
    AND last_user_message_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_agents_daemon_execution
  ON agents (owner_daemon_id, owner_execution_id)
  WHERE owner_daemon_id IS NOT NULL
    AND owner_execution_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_agents_holding_sessions
  ON agents (id, provider, archived_at, internal, background)
  WHERE (archived_at IS NULL OR internal = 1 OR background = 1);

CREATE INDEX IF NOT EXISTS idx_agents_title
  ON agents (title)
  WHERE title IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_agents_archived_mid_turn
  ON agents (id)
  WHERE archived_at IS NOT NULL
    AND last_status IN ('initializing', 'running');

CREATE INDEX IF NOT EXISTS idx_agent_provider_sessions_lookup
  ON agent_provider_sessions (provider, session_id, is_current);
`;

// An older daemon can read and write a database with this index, so it is not a breaking step.
const SCHEMA_V2 = `
CREATE INDEX IF NOT EXISTS idx_agents_history
  ON agents (${ORDER_EXPRESSIONS.updated_at})
  WHERE internal = 0;
`;

// Indexes only, so not a breaking step either. The second lets `readCounts` skip the records.
const SCHEMA_V3 = `
CREATE INDEX IF NOT EXISTS idx_agents_created
  ON agents (${ORDER_EXPRESSIONS.created_at})
  WHERE internal = 0;

CREATE INDEX IF NOT EXISTS idx_agents_listed
  ON agents (workspace_id, provider, background, archived_at, last_status, id, internal)
  WHERE internal = 0
    AND workspace_id IS NOT NULL;
`;

export const agentStorageSchema: SchemaModule = {
  name: "agents",
  migrations: [
    { up: (sql) => sql.exec(SCHEMA_V1) },
    { up: (sql) => sql.exec(SCHEMA_V2) },
    { up: (sql) => sql.exec(SCHEMA_V3) },
  ],
};

const LEGACY_IMPORT_KEY = "legacy_json_import_v1";

const LegacyImportSchema = z.object({
  importedCount: z.number(),
  skippedCount: z.number(),
  /** `pending` until the imported directory is renamed. */
  legacyDir: z.enum(["pending", "retired"]),
});

export type AgentLegacyImport = z.infer<typeof LegacyImportSchema>;

interface RecordRow {
  id: string;
  record_json: string;
}

interface HeadRow {
  id: string;
  provider: string;
  workspace_id: string;
  title: string | null;
  internal: number;
  background: number;
  created_at: string;
  last_user_message_at: string | null;
}

interface OrderedRow {
  id: string;
  provider: string;
  workspace_id: string;
  title: string | null;
  last_status: StoredAgentRecord["lastStatus"];
  internal: number;
  background: number;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  last_activity_at: string | null;
  sort_value: number;
}

function toListRow(row: OrderedRow): AgentListRow {
  return {
    id: row.id,
    provider: row.provider,
    workspaceId: row.workspace_id,
    title: row.title,
    lastStatus: row.last_status,
    internal: row.internal === 1,
    background: row.background === 1,
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastActivityAt: row.last_activity_at ?? undefined,
  };
}

/**
 * Agent records as rows of `paseo.db`. `record_json` holds the whole record; the other columns and
 * `agent_provider_sessions` repeat what SQL filters by.
 */
export class AgentStorageTable {
  constructor(
    private readonly database: DaemonDatabase,
    /** Turns stored JSON into a record, or null for one this daemon cannot read. */
    private readonly decode: (json: string, agentId: string) => StoredAgentRecord | null,
  ) {}

  get(agentId: string): StoredAgentRecord | null {
    const [record] = this.readRecords("SELECT id, record_json FROM agents WHERE id = ?", agentId);
    return record ?? null;
  }

  readAll(): StoredAgentRecord[] {
    return this.readRecords("SELECT id, record_json FROM agents");
  }

  readActive(): StoredAgentRecord[] {
    return this.readRecords("SELECT id, record_json FROM agents WHERE archived_at IS NULL");
  }

  readByWorkspaces(workspaceIds: readonly string[]): StoredAgentRecord[] {
    return this.readRecords(
      "SELECT id, record_json FROM agents " +
        "WHERE workspace_id IN (SELECT value FROM json_each(?))",
      JSON.stringify(workspaceIds),
    );
  }

  /** Every agent of `workspaceIds`, archived too, from columns alone. */
  readHeadsByWorkspaces(workspaceIds: readonly string[]): AgentHead[] {
    const rows = this.database.read((sql) =>
      sql.all<HeadRow>(
        "SELECT id, provider, workspace_id, title, internal, background, created_at, " +
          "last_user_message_at FROM agents " +
          "WHERE workspace_id IN (SELECT value FROM json_each(?)) " +
          "ORDER BY workspace_id, archived_at, id",
        JSON.stringify(workspaceIds),
      ),
    );
    return rows.map((row) => ({
      id: row.id,
      provider: row.provider,
      workspaceId: row.workspace_id,
      title: row.title,
      internal: row.internal === 1,
      background: row.background === 1,
      createdAt: row.created_at,
      lastUserMessageAt: row.last_user_message_at ?? undefined,
    }));
  }

  /**
   * The next rows in order, at least `limit` of them unless the listing ends first. Rows that sort
   * alike all come in one batch, so the caller can break ties however it likes.
   */
  readOrdered(query: AgentOrderQuery): AgentOrderBatch {
    const order = ORDER_EXPRESSIONS[query.key];
    const direction = query.direction === "asc" ? "ASC" : "DESC";
    const { conditions, params } = listConditions(query);
    const select =
      "SELECT id, provider, workspace_id, title, last_status, internal, background, " +
      `archived_at, created_at, updated_at, last_activity_at, ${order} AS sort_value ` +
      `FROM agents WHERE ${conditions.join(" AND ")}`;

    return this.database.read((sql) => {
      const bounds: string[] = [];
      const boundParams: number[] = [];
      if (query.from) {
        const past = query.direction === "asc" ? ">" : "<";
        bounds.push(`${order} ${past}${query.from.inclusive ? "=" : ""} ?`);
        boundParams.push(query.from.sortValue);
      }
      const rows = sql.all<OrderedRow>(
        `${[select, ...bounds].join(" AND ")} ORDER BY ${order} ${direction} LIMIT ?`,
        ...params,
        ...boundParams,
        query.limit,
      );
      const last = rows.at(-1);
      if (!last || rows.length < query.limit) {
        return { rows: rows.map(toListRow), next: null };
      }
      const tied = sql.all<OrderedRow>(`${select} AND ${order} = ?`, ...params, last.sort_value);
      return {
        rows: [...rows.filter((row) => row.sort_value !== last.sort_value), ...tied].map(toListRow),
        next: { sortValue: last.sort_value, inclusive: false },
      };
    });
  }

  /** Counts the listing's agents from columns, leaving out `excludeAgentIds`. */
  readCounts(query: AgentListQuery, excludeAgentIds: readonly string[]): AgentCount[] {
    const { conditions, params } = listConditions(query);
    if (excludeAgentIds.length > 0) {
      conditions.push("id NOT IN (SELECT value FROM json_each(?))");
      params.push(JSON.stringify(excludeAgentIds));
    }
    const rows = this.database.read((sql) =>
      sql.all<{ workspaceId: string; provider: string; background: number; count: number }>(
        "SELECT workspace_id AS workspaceId, provider, background, COUNT(*) AS count " +
          `FROM agents WHERE ${conditions.join(" AND ")} ` +
          "GROUP BY workspace_id, provider, background",
        ...params,
      ),
    );
    return rows.map(({ workspaceId, provider, background, count }) => ({
      workspaceId,
      provider,
      background: background === 1,
      count,
    }));
  }

  /** Archived records that still say a turn was under way. */
  readArchivedMidTurn(): StoredAgentRecord[] {
    return this.readRecords(
      `SELECT id, record_json FROM agents WHERE archived_at IS NOT NULL AND ${IS_MID_TURN_SQL}`,
    );
  }

  readWithoutWorkspaceId(): StoredAgentRecord[] {
    return this.readRecords("SELECT id, record_json FROM agents WHERE workspace_id IS NULL");
  }

  readByProviderSession(input: {
    providers: readonly string[];
    sessionId: string;
    includePreviousSessions: boolean;
  }): StoredAgentRecord[] {
    const current = input.includePreviousSessions ? "" : " AND is_current = 1";
    return this.readRecords(
      "SELECT id, record_json FROM agents WHERE id IN (" +
        "SELECT agent_id FROM agent_provider_sessions " +
        `WHERE provider IN (SELECT value FROM json_each(?)) AND session_id = ?${current})`,
      JSON.stringify(input.providers),
      input.sessionId,
    );
  }

  /** Reads columns only, so it costs nothing for the archived agents the picker offers again. */
  readImportHoldings(agentIds: readonly string[]): ImportHoldings {
    // A current handle is filed under its agent's provider, a previous one under its own.
    const sessions = this.database.read((sql) =>
      sql.all<{ provider: string; handle: string; isSessionId: number }>(
        "SELECT CASE held.is_current WHEN 1 THEN agents.provider ELSE held.provider END " +
          "AS provider, held.session_id AS handle, held.is_session_id AS isSessionId " +
          "FROM agents CROSS JOIN agent_provider_sessions AS held ON held.agent_id = agents.id " +
          `WHERE ${HOLDS_SESSIONS_SQL}`,
      ),
    );
    const restorableAgentIds = this.readIds(
      "SELECT id FROM agents " +
        `WHERE id IN (SELECT value FROM json_each(?)) AND NOT ${HOLDS_SESSIONS_SQL}`,
      JSON.stringify(agentIds),
    );
    return {
      sessions: sessions.map(({ provider, handle, isSessionId }) => ({
        provider,
        handle,
        isSessionId: isSessionId === 1,
      })),
      restorableAgentIds: new Set(restorableAgentIds),
    };
  }

  readByDaemonExecution(owner: DaemonAgentOwner): StoredAgentRecord | null {
    const [record] = this.readRecords(
      "SELECT id, record_json FROM agents " +
        "WHERE owner_daemon_id = ? AND owner_execution_id = ? ORDER BY updated_at DESC LIMIT 1",
      owner.daemonId,
      owner.executionId,
    );
    return record ?? null;
  }

  /** Each workspace's latest prompt, not counting internal or background agents. */
  readLastUserMessageTimes(input: {
    workspaceIds: readonly string[] | undefined;
    excludeAgentIds: readonly string[];
  }): Map<string, string> {
    const conditions = [
      "workspace_id IS NOT NULL",
      "internal = 0",
      "background = 0",
      "last_user_message_at IS NOT NULL",
    ];
    const params: SqlValue[] = [];
    if (input.excludeAgentIds.length > 0) {
      conditions.push("id NOT IN (SELECT value FROM json_each(?))");
      params.push(JSON.stringify(input.excludeAgentIds));
    }
    if (input.workspaceIds) {
      conditions.push("workspace_id IN (SELECT value FROM json_each(?))");
      params.push(JSON.stringify(input.workspaceIds));
    }
    const rows = this.database.read((sql) =>
      sql.all<{ workspaceId: string; at: string }>(
        "SELECT workspace_id AS workspaceId, MAX(last_user_message_at) AS at FROM agents " +
          `WHERE ${conditions.join(" AND ")} GROUP BY workspace_id`,
        ...params,
      ),
    );
    return new Map(rows.filter((row) => row.at).map((row) => [row.workspaceId, row.at]));
  }

  /** Ids of agents that are not internal and start with `prefix`. */
  readIdsByPrefix(prefix: string, options: { ignoreCase: boolean }): string[] {
    // Agent ids are UUIDs, written in one case or the other, so both are ranges of the id index.
    const spellings = options.ignoreCase
      ? new Set([prefix, prefix.toLowerCase(), prefix.toUpperCase()])
      : [prefix];
    const ids = Array.from(spellings, (spelling) =>
      this.readIds(
        "SELECT id FROM agents WHERE id >= ? AND id < ? AND internal = 0",
        spelling,
        `${spelling}\u{10FFFF}`,
      ),
    );
    return Array.from(new Set(ids.flat()));
  }

  /** Ids of agents that are not internal and titled exactly `title`. */
  readIdsByTitle(title: string): string[] {
    return this.readIds("SELECT id FROM agents WHERE title = ? AND internal = 0", title);
  }

  count(): number {
    return this.database.read(
      (sql) => sql.get<{ count: number }>("SELECT COUNT(*) AS count FROM agents")?.count ?? 0,
    );
  }

  /** Writes the record unless it is already stored in this form, and says whether it wrote. */
  writeIfChanged(record: StoredAgentRecord): boolean {
    const json = encodeAgentRecord(record);
    return this.database.write((sql) => {
      const stored = sql.get<{ record_json: string }>(
        "SELECT record_json FROM agents WHERE id = ?",
        record.id,
      );
      if (stored?.record_json === json) return false;
      upsertAgent(sql, record, json);
      replaceProviderSessions(sql, record);
      return true;
    });
  }

  delete(agentId: string): void {
    this.database.write((sql) => {
      sql.run("DELETE FROM agents WHERE id = ?", agentId);
    });
  }

  readLegacyImport(): AgentLegacyImport | null {
    const row = this.database.read((sql) =>
      sql.get<{ value: string }>(
        "SELECT value FROM agent_storage_meta WHERE key = ?",
        LEGACY_IMPORT_KEY,
      ),
    );
    return row ? LegacyImportSchema.parse(JSON.parse(row.value)) : null;
  }

  /**
   * Imports one batch in one transaction. A stored record is replaced only by a newer one, so
   * repeating a batch changes nothing. `marker` goes with the last batch and stops a second import.
   */
  importLegacy(records: readonly StoredAgentRecord[], marker?: AgentLegacyImport): void {
    this.database.write((sql) => {
      for (const record of records) {
        const changed = upsertAgent(sql, record, encodeAgentRecord(record), {
          onlyNewer: true,
        });
        if (changed) replaceProviderSessions(sql, record);
      }
      if (marker) writeLegacyImport(sql, marker);
    });
  }

  markLegacyImport(marker: AgentLegacyImport): void {
    this.database.write((sql) => writeLegacyImport(sql, marker));
  }

  private readIds(query: string, ...params: SqlValue[]): string[] {
    return this.database.read((sql) => sql.all<{ id: string }>(query, ...params)).map((r) => r.id);
  }

  private readRecords(query: string, ...params: SqlValue[]): StoredAgentRecord[] {
    return this.database
      .read((sql) => sql.all<RecordRow>(query, ...params))
      .flatMap((row) => this.decode(row.record_json, row.id) ?? []);
  }
}

function listConditions(query: AgentListQuery): { conditions: string[]; params: SqlValue[] } {
  const conditions = ["internal = 0"];
  const params: SqlValue[] = [];
  if (query.workspaceId) {
    conditions.push("workspace_id = ?");
    params.push(query.workspaceId);
  } else {
    conditions.push("workspace_id IS NOT NULL");
  }
  if (query.archived !== "include") {
    conditions.push(`archived_at IS ${query.archived === "only" ? "NOT NULL" : "NULL"}`);
  }
  for (const [key, value] of Object.entries(query.labels ?? {})) {
    conditions.push(
      "EXISTS (SELECT 1 FROM json_each(record_json, '$.labels') WHERE key = ? AND value = ?)",
    );
    params.push(key, value);
  }
  if (query.excludeSubagents) {
    conditions.push(
      "NOT EXISTS (SELECT 1 FROM json_each(record_json, '$.labels') " +
        "WHERE key = ? AND trim(value, ?) <> '')",
    );
    params.push(PARENT_AGENT_ID_LABEL, TRIMMED_BY_JS);
  }
  if (query.statuses?.length) {
    conditions.push("last_status IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(query.statuses));
  }
  return { conditions, params };
}

/** `JSON.stringify` escapes NUL bytes and lone surrogates, which SQLite text would not keep. */
export function encodeAgentRecord(record: StoredAgentRecord): string {
  return JSON.stringify(record);
}

// Not `INSERT OR REPLACE`: replacing deletes the row and cascades to its provider sessions.
function upsertAgent(
  sql: WriteSql,
  record: StoredAgentRecord,
  json: string,
  options?: { onlyNewer: boolean },
): boolean {
  const owner = record.owner?.kind === "daemon" ? record.owner : null;
  const columns = [
    record.id,
    record.provider,
    record.cwd,
    record.workspaceId || null,
    record.title ?? null,
    // The schema's default, which reading the record back applies too.
    record.lastStatus,
    record.internal ? 1 : 0,
    record.background ? 1 : 0,
    owner?.daemonId ?? null,
    owner?.executionId ?? null,
    record.createdAt,
    record.updatedAt,
    record.lastActivityAt ?? null,
    record.lastUserMessageAt ?? null,
    record.archivedAt || null,
    json,
  ];
  const { changes } = sql.run(
    "INSERT INTO agents (id, provider, cwd, workspace_id, title, last_status, internal, " +
      "background, owner_daemon_id, owner_execution_id, created_at, updated_at, " +
      "last_activity_at, last_user_message_at, archived_at, record_json) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT (id) DO UPDATE SET provider = excluded.provider, cwd = excluded.cwd, " +
      "workspace_id = excluded.workspace_id, title = excluded.title, " +
      "last_status = excluded.last_status, internal = excluded.internal, " +
      "background = excluded.background, owner_daemon_id = excluded.owner_daemon_id, " +
      "owner_execution_id = excluded.owner_execution_id, created_at = excluded.created_at, " +
      "updated_at = excluded.updated_at, last_activity_at = excluded.last_activity_at, " +
      "last_user_message_at = excluded.last_user_message_at, " +
      "archived_at = excluded.archived_at, record_json = excluded.record_json" +
      (options?.onlyNewer ? " WHERE excluded.updated_at > agents.updated_at" : ""),
    ...columns,
  );
  return changes > 0;
}

function replaceProviderSessions(sql: WriteSql, record: StoredAgentRecord): void {
  sql.run("DELETE FROM agent_provider_sessions WHERE agent_id = ?", record.id);
  const handles = [
    ...(record.persistence ? [{ handle: record.persistence, isCurrent: 1 }] : []),
    ...(record.previousSessions ?? []).map((handle) => ({ handle, isCurrent: 0 })),
  ];
  for (const { handle, isCurrent } of handles) {
    for (const { handle: sessionId, isSessionId } of providerSessionHandles(handle)) {
      sql.run(
        "INSERT INTO agent_provider_sessions " +
          "(agent_id, provider, session_id, is_current, is_session_id) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT DO UPDATE SET is_session_id = max(is_session_id, excluded.is_session_id)",
        record.id,
        handle.provider,
        sessionId,
        isCurrent,
        isSessionId ? 1 : 0,
      );
    }
  }
}

function writeLegacyImport(sql: WriteSql, marker: AgentLegacyImport): void {
  sql.run(
    "INSERT INTO agent_storage_meta (key, value) VALUES (?, ?) " +
      "ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    LEGACY_IMPORT_KEY,
    JSON.stringify(marker),
  );
}
