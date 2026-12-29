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

/** All sort keys supported natively by `queryRows`. */
export type AgentSortKey =
  | "status_priority"
  | "created_at"
  | "updated_at"
  | "title"
  | "archived_at";

export interface AgentSortSpec {
  key: AgentSortKey;
  direction: "asc" | "desc";
}

export type AgentRowOrder =
  | { kind: "sort"; specs: readonly AgentSortSpec[] }
  | { kind: "attention" }
  | { kind: "activity" };

/** Hard upper bound enforced on every bounded `queryRows` call. */
export const MAX_AGENT_QUERY_LIMIT = 500;

// The sort value in milliseconds, so it equals what `Date.parse` reads from the record.
const millisecondsSql = (seconds: string) => `CAST(round(ifnull(${seconds}, 0) * 1000) AS INTEGER)`;
const secondsSql = (column: string) => `unixepoch(${column}, 'subsec')`;
const UPDATED_AT = secondsSql("updated_at");
const LAST_ACTIVITY_AT = secondsSql("last_activity_at");
const CREATED_AT_MS_SQL = millisecondsSql(secondsSql("created_at"));
// The later of the two, as `resolveStoredAgentUpdatedAt` picks. The history and updated indexes
// repeat this expression, and SQLite only uses them for an identical one.
const UPDATED_AT_MS_SQL = millisecondsSql(
  `max(ifnull(${UPDATED_AT}, ${LAST_ACTIVITY_AT}), ifnull(${LAST_ACTIVITY_AT}, ${UPDATED_AT}))`,
);
const ARCHIVED_AT_MS_SQL = millisecondsSql(secondsSql("archived_at"));
const TITLE_LOWER_SQL = "LOWER(COALESCE(title, ''))";
const REQUIRES_ATTENTION_INT_SQL =
  "CASE WHEN json_extract(record_json, '$.requiresAttention') = 1 THEN 1 ELSE 0 END";
const STATUS_PRIORITY_SQL =
  "CASE " +
  "WHEN json_extract(record_json, '$.requiresAttention') = 1 " +
  "AND json_extract(record_json, '$.attentionReason') = 'permission' THEN 0 " +
  "WHEN json_extract(record_json, '$.requiresAttention') = 1 " +
  "AND json_extract(record_json, '$.attentionReason') = 'error' THEN 1 " +
  "WHEN last_status = 'running' THEN 2 " +
  "WHEN last_status = 'initializing' THEN 3 " +
  "ELSE 4 END";
const ATTENTION_STATUS_RANK_SQL =
  "CASE last_status " +
  "WHEN 'running' THEN 0 " +
  "WHEN 'initializing' THEN 1 " +
  "WHEN 'idle' THEN 2 " +
  "WHEN 'error' THEN 3 " +
  "ELSE 4 END";
const ACTIVE_ATTENTION_TIMESTAMP_SEC_SQL =
  "CASE WHEN json_extract(record_json, '$.requiresAttention') = 1 " +
  "THEN unixepoch(json_extract(record_json, '$.attentionTimestamp'), 'subsec') " +
  "ELSE NULL END";
const ACTIVITY_AT_MS_SQL =
  `max(${UPDATED_AT_MS_SQL}, ` +
  `${millisecondsSql(secondsSql("last_user_message_at"))}, ` +
  `${millisecondsSql(ACTIVE_ATTENTION_TIMESTAMP_SEC_SQL)}, ` +
  `${ARCHIVED_AT_MS_SQL}, ` +
  `${CREATED_AT_MS_SQL})`;
const EFFECTIVE_THINKING_OPTION_SQL =
  "NULLIF(trim(CASE " +
  "WHEN json_type(record_json, '$.runtimeInfo.thinkingOptionId') IS NOT NULL THEN " +
  "CASE WHEN json_type(record_json, '$.runtimeInfo.thinkingOptionId') = 'text' " +
  "THEN json_extract(record_json, '$.runtimeInfo.thinkingOptionId') ELSE NULL END " +
  "ELSE " +
  "CASE WHEN json_type(record_json, '$.config.thinkingOptionId') = 'text' " +
  "THEN json_extract(record_json, '$.config.thinkingOptionId') ELSE NULL END " +
  "END, ?), '')";

const ORDER_EXPRESSIONS: Record<AgentOrderKey, string> = {
  created_at: CREATED_AT_MS_SQL,
  updated_at: UPDATED_AT_MS_SQL,
  archived_at: ARCHIVED_AT_MS_SQL,
};

const SORT_KEY_EXPRESSIONS: Record<AgentSortKey, string> = {
  created_at: CREATED_AT_MS_SQL,
  updated_at: UPDATED_AT_MS_SQL,
  archived_at: ARCHIVED_AT_MS_SQL,
  title: TITLE_LOWER_SQL,
  status_priority: STATUS_PRIORITY_SQL,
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

/** Slim column projection read by SQLite before deciding whether to hydrate a page. */
export interface AgentQueryRow {
  id: string;
  provider: string;
  cwd: string;
  workspaceId: string;
  title: string | null;
  lastStatus: StoredAgentRecord["lastStatus"];
  internal: boolean;
  background: boolean;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string | undefined;
  lastUserMessageAt: string | null;
  requiresAttention: boolean;
  attentionReason: "finished" | "error" | "permission" | null;
  attentionTimestamp: string | null;
  model: string | null;
  sortValues: Array<number | string>;
}

export interface AgentQueryFilter {
  workspaceIds?: readonly string[];
  excludeWorkspaceIds?: readonly string[];
  archived: "exclude" | "include" | "only";
  excludeBackgroundAgents?: boolean;
  statuses?: readonly StoredAgentRecord["lastStatus"][];
  labels?: Record<string, string>;
  excludeSubagents?: boolean;
  cwd?: { normalizedBase: string; platform: NodeJS.Platform; drivePrefix?: string };
  requiresAttention?: boolean;
  /** `undefined` = unfiltered; `null` = explicitly no effective thinking option. */
  thinkingOptionId?: string | null;
  allowedProviders?: readonly string[];
  excludedProviders?: readonly string[];
  excludeIds?: readonly string[];
}

/** Keyset position encoding every sort expression value plus `id`. */
export interface AgentQueryPosition {
  values: readonly (number | string)[];
  id: string;
}

export interface AgentRowQuery {
  filter: AgentQueryFilter;
  order: AgentRowOrder;
  after?: AgentQueryPosition;
  /** Strictly bounded positive integer (1 <= limit <= 500). Enforced inside `AgentStorageTable`. */
  limit: number;
}

export interface AgentRowBatch {
  rows: AgentQueryRow[];
  /** Keyset position of the last row when more rows may exist, or null at end of table. */
  endPosition: AgentQueryPosition | null;
}

/** What a list of a workspace's agents shows and orders them by. */
export type AgentHead = WorkspaceAgent<
  "id" | "provider" | "title" | "internal" | "background" | "createdAt" | "lastUserMessageAt"
>;

/** A place in the order. `inclusive` keeps the rows that sort there. */
export interface AgentOrderPosition {
  sortValue: number;
  inclusive: boolean;
}

/** One batch of a listing of agents that are not internal and have a workspace. */
export interface AgentOrderQuery {
  key: AgentOrderKey;
  direction: "asc" | "desc";
  workspaceId?: string;
  archived: "exclude" | "include" | "only";
  labels?: Record<string, string>;
  statuses?: readonly string[];
  /** Leave out agents labelled with a parent agent, as `isDelegatedAgent` reads the label. */
  excludeSubagents?: boolean;
  from?: AgentOrderPosition;
  limit: number;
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

// Non-breaking partial expression indexes: zero columns added, and older daemons running the
// original 16-column INSERT/UPDATE automatically keep every expression index in sync.
// `idx_agents_updated` is a strict superset of V2's `idx_agents_history`, so dropping
// `idx_agents_history` avoids duplicate index writes while older daemons still plan onto it.
const SCHEMA_V3 = `
DROP INDEX IF EXISTS idx_agents_history;

CREATE INDEX IF NOT EXISTS idx_agents_updated
  ON agents (${UPDATED_AT_MS_SQL} DESC, id ASC)
  WHERE internal = 0;

CREATE INDEX IF NOT EXISTS idx_agents_created
  ON agents (${CREATED_AT_MS_SQL} DESC, id ASC)
  WHERE internal = 0;

CREATE INDEX IF NOT EXISTS idx_agents_archived
  ON agents (${ARCHIVED_AT_MS_SQL} DESC, id ASC)
  WHERE internal = 0 AND archived_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_agents_title_lower
  ON agents (${TITLE_LOWER_SQL}, id ASC)
  WHERE internal = 0;

CREATE INDEX IF NOT EXISTS idx_agents_status_priority
  ON agents (${STATUS_PRIORITY_SQL} ASC, id ASC)
  WHERE internal = 0;

CREATE INDEX IF NOT EXISTS idx_agents_attention
  ON agents (${REQUIRES_ATTENTION_INT_SQL} DESC, ${ATTENTION_STATUS_RANK_SQL} ASC, ${ACTIVITY_AT_MS_SQL} DESC, id ASC)
  WHERE internal = 0;

CREATE INDEX IF NOT EXISTS idx_agents_activity
  ON agents (${ACTIVITY_AT_MS_SQL} DESC, id ASC)
  WHERE internal = 0;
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

interface QueryRawRow {
  id: string;
  provider: string;
  cwd: string;
  workspace_id: string;
  title: string | null;
  last_status: StoredAgentRecord["lastStatus"];
  internal: number;
  background: number;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  last_activity_at: string | null;
  last_user_message_at: string | null;
  requires_attention: number;
  attention_reason: unknown;
  attention_timestamp: unknown;
  model: unknown;
  [sortCol: `sort_${number}`]: number | string;
}

interface OrderTerm {
  expr: string;
  direction: "asc" | "desc";
  valueType: "number" | "string";
}

function normalizeAttentionReason(value: unknown): AgentQueryRow["attentionReason"] {
  return value === "finished" || value === "error" || value === "permission" ? value : null;
}

function toQueryRow(row: QueryRawRow, sortTermCount: number): AgentQueryRow {
  const sortValues: Array<number | string> = [];
  for (let i = 0; i < sortTermCount; i++) {
    sortValues.push(row[`sort_${i}`]);
  }
  const requiresAttention = row.requires_attention === 1;
  return {
    id: row.id,
    provider: row.provider,
    cwd: row.cwd,
    workspaceId: row.workspace_id,
    title: row.title,
    lastStatus: row.last_status,
    internal: row.internal === 1,
    background: row.background === 1,
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastActivityAt: row.last_activity_at ?? undefined,
    lastUserMessageAt: row.last_user_message_at,
    requiresAttention,
    attentionReason: requiresAttention ? normalizeAttentionReason(row.attention_reason) : null,
    attentionTimestamp:
      requiresAttention && typeof row.attention_timestamp === "string"
        ? row.attention_timestamp
        : null,
    model: typeof row.model === "string" ? row.model : null,
    sortValues,
  };
}

function validateQueryLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_AGENT_QUERY_LIMIT) {
    throw new RangeError(
      `AgentRowQuery limit must be an integer between 1 and ${MAX_AGENT_QUERY_LIMIT}; got ${String(limit)}`,
    );
  }
}

/** Directions of every ordered term in `order` (before the implicit `id ASC` tie-breaker). */
export function resolveAgentRowOrderDirections(order: AgentRowOrder): ("asc" | "desc")[] {
  return resolveOrderTerms(order).map((term) => term.direction);
}

function resolveOrderTerms(order: AgentRowOrder): OrderTerm[] {
  if (order.kind === "attention") {
    return [
      { expr: REQUIRES_ATTENTION_INT_SQL, direction: "desc", valueType: "number" },
      { expr: ATTENTION_STATUS_RANK_SQL, direction: "asc", valueType: "number" },
      { expr: ACTIVITY_AT_MS_SQL, direction: "desc", valueType: "number" },
    ];
  }
  if (order.kind === "activity") {
    return [{ expr: ACTIVITY_AT_MS_SQL, direction: "desc", valueType: "number" }];
  }
  if (order.specs.length === 0) {
    throw new RangeError("AgentRowQuery sort specs must not be empty");
  }
  const seen = new Set<string>();
  return order.specs.map((spec) => {
    const expr = SORT_KEY_EXPRESSIONS[spec.key];
    if (!expr) {
      throw new RangeError(`Unknown AgentRowQuery sort key: ${String(spec.key)}`);
    }
    if (seen.has(spec.key)) {
      throw new RangeError(`Duplicate AgentRowQuery sort key: ${spec.key}`);
    }
    seen.add(spec.key);
    return {
      expr,
      direction: spec.direction,
      valueType: spec.key === "title" ? "string" : "number",
    };
  });
}

function validateQueryAfter(after: AgentQueryPosition, terms: readonly OrderTerm[]): void {
  if (after.values.length !== terms.length) {
    throw new RangeError(
      `AgentRowQuery after cursor expects ${terms.length} sort value(s); got ${after.values.length}`,
    );
  }
  for (let i = 0; i < terms.length; i++) {
    const expected = terms[i]!.valueType;
    const value = after.values[i];
    if (expected === "number") {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new RangeError(
          `AgentRowQuery after cursor value[${i}] must be a finite number; got ${String(value)}`,
        );
      }
    } else if (typeof value !== "string") {
      throw new RangeError(
        `AgentRowQuery after cursor value[${i}] must be a string; got ${typeof value}`,
      );
    }
  }
  if (typeof after.id !== "string") {
    throw new RangeError(`AgentRowQuery after cursor id must be a string; got ${typeof after.id}`);
  }
}

function normalizeThinkingFilter(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function appendCwdCondition(
  cwd: { normalizedBase: string; platform: NodeJS.Platform; drivePrefix?: string },
  conditions: string[],
  params: SqlValue[],
): void {
  if (cwd.platform === "win32") {
    const base = cwd.normalizedBase.replace(/\\/g, "/").replace(/\/$/, "").toLowerCase();
    const prefix = `${base}/`;
    const slashed = "replace(cwd, '\\', '/')";
    const drivePrefix = cwd.drivePrefix?.toLowerCase();
    // On Windows, `path.resolve(".", "/foo")` prepends the current drive letter to drive-relative
    // rooted paths (single leading slash, not UNC `//`). Mirror that when `drivePrefix` is given
    // so SQLite matches JS `expandUserPath(candidateCwd)` on stored POSIX-shaped paths.
    const normalizedCwd = drivePrefix
      ? `unicode_lower(rtrim(CASE WHEN substr(${slashed}, 1, 1) = '/' AND substr(${slashed}, 1, 2) <> '//' THEN ? || ${slashed} ELSE ${slashed} END, '/'))`
      : `unicode_lower(CASE WHEN substr(${slashed}, -1) = '/' THEN substr(${slashed}, 1, length(${slashed}) - 1) ELSE ${slashed} END)`;
    conditions.push(`(${normalizedCwd} = ? OR substr(${normalizedCwd}, 1, length(?)) = ?)`);
    if (drivePrefix) {
      params.push(drivePrefix, base, drivePrefix, prefix, prefix);
    } else {
      params.push(base, prefix, prefix);
    }
    return;
  }
  const base = cwd.normalizedBase.replace(/\/$/, "");
  const prefix = `${base}/`;
  const normalizedCwd =
    "CASE WHEN substr(cwd, -1) = '/' THEN substr(cwd, 1, length(cwd) - 1) ELSE cwd END";
  conditions.push(`(${normalizedCwd} = ? OR substr(${normalizedCwd}, 1, length(?)) = ?)`);
  params.push(base, prefix, prefix);
}

function appendWorkspaceConditions(
  filter: AgentQueryFilter,
  conditions: string[],
  params: SqlValue[],
): void {
  if (filter.workspaceIds !== undefined) {
    const uniqueIds = Array.from(new Set(filter.workspaceIds));
    if (uniqueIds.length === 1) {
      conditions.push("workspace_id = ?");
      params.push(uniqueIds[0]!);
    } else {
      conditions.push("workspace_id IN (SELECT value FROM json_each(?))");
      params.push(JSON.stringify(uniqueIds));
    }
  } else {
    conditions.push("workspace_id IS NOT NULL");
  }

  if (filter.excludeWorkspaceIds?.length) {
    const uniqueExcluded = Array.from(new Set(filter.excludeWorkspaceIds));
    if (uniqueExcluded.length === 1) {
      conditions.push("workspace_id <> ?");
      params.push(uniqueExcluded[0]!);
    } else {
      conditions.push("workspace_id NOT IN (SELECT value FROM json_each(?))");
      params.push(JSON.stringify(uniqueExcluded));
    }
  }
}

function appendJsonFilterConditions(
  filter: AgentQueryFilter,
  conditions: string[],
  params: SqlValue[],
): void {
  for (const [key, value] of Object.entries(filter.labels ?? {})) {
    conditions.push(
      "EXISTS (SELECT 1 FROM json_each(record_json, '$.labels') WHERE key = ? AND value = ?)",
    );
    params.push(key, value);
  }
  if (filter.excludeSubagents) {
    conditions.push(
      "NOT EXISTS (SELECT 1 FROM json_each(record_json, '$.labels') " +
        "WHERE key = ? AND trim(value, ?) <> '')",
    );
    params.push(PARENT_AGENT_ID_LABEL, TRIMMED_BY_JS);
  }
  if (typeof filter.requiresAttention === "boolean") {
    conditions.push(`${REQUIRES_ATTENTION_INT_SQL} = ?`);
    params.push(filter.requiresAttention ? 1 : 0);
  }
  if (filter.thinkingOptionId !== undefined) {
    const expected = normalizeThinkingFilter(filter.thinkingOptionId);
    if (expected === null) {
      conditions.push(`${EFFECTIVE_THINKING_OPTION_SQL} IS NULL`);
      params.push(TRIMMED_BY_JS);
    } else {
      conditions.push(`${EFFECTIVE_THINKING_OPTION_SQL} = ?`);
      params.push(TRIMMED_BY_JS, expected);
    }
  }
}

function appendSetFilterConditions(
  filter: AgentQueryFilter,
  conditions: string[],
  params: SqlValue[],
): void {
  if (filter.statuses?.length) {
    conditions.push("last_status IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(filter.statuses));
  }
  if (filter.allowedProviders !== undefined) {
    conditions.push("provider IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(filter.allowedProviders));
  }
  if (filter.excludedProviders?.length) {
    conditions.push("provider NOT IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(filter.excludedProviders));
  }
  if (filter.excludeIds?.length) {
    conditions.push("id NOT IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(filter.excludeIds));
  }
}

/** Shared WHERE builder for `queryRows` and `countByWorkspace` so filter semantics never drift. */
function buildAgentQueryWhere(
  filter: AgentQueryFilter,
): { empty: true } | { empty: false; conditions: string[]; params: SqlValue[] } {
  if (filter.workspaceIds?.length === 0 || filter.allowedProviders?.length === 0) {
    return { empty: true };
  }

  const conditions = ["internal = 0"];
  const params: SqlValue[] = [];

  appendWorkspaceConditions(filter, conditions, params);
  if (filter.archived === "exclude") {
    conditions.push("archived_at IS NULL");
  } else if (filter.archived === "only") {
    conditions.push("archived_at IS NOT NULL");
  }
  if (filter.excludeBackgroundAgents) {
    conditions.push("background = 0");
  }
  if (filter.cwd) {
    appendCwdCondition(filter.cwd, conditions, params);
  }
  appendSetFilterConditions(filter, conditions, params);
  appendJsonFilterConditions(filter, conditions, params);

  return { empty: false, conditions, params };
}

interface PrefixSeekBranch {
  conditions: string[];
  params: SqlValue[];
  orderBy: string;
}

function formatOrderBy(terms: readonly OrderTerm[]): string {
  return [
    ...terms.map((term) => `${term.expr} ${term.direction === "asc" ? "ASC" : "DESC"}`),
    "id ASC",
  ].join(", ");
}

/**
 * Splits a strict lexicographic keyset seek `(e_0, ..., e_{m-1}, id) > (v_0, ..., v_{m-1}, lastId)`
 * into disjoint equality-prefix branches ordered from tightest (`e_0 = v_0 AND ... AND id > lastId`)
 * to widest (`e_0 <op> v_0`). Each branch seeks directly on all leading indexed keys in SQLite so
 * deep pagination within large equal-priority or equal-attention groups never rescans earlier rows.
 */
function buildPrefixSeekBranches(
  terms: readonly OrderTerm[],
  after: AgentQueryPosition,
  fixedLeadingTerms: number,
): PrefixSeekBranch[] {
  const branches: PrefixSeekBranch[] = [];
  for (let branch = terms.length; branch >= fixedLeadingTerms; branch--) {
    const conditions: string[] = [];
    const params: SqlValue[] = [];
    for (let i = fixedLeadingTerms; i < branch; i++) {
      conditions.push(`${terms[i]!.expr} = ?`);
      params.push(after.values[i]!);
    }
    if (branch === terms.length) {
      conditions.push("id > ?");
      params.push(after.id);
      branches.push({ conditions, params, orderBy: "id ASC" });
    } else {
      const term = terms[branch]!;
      const strictOp = term.direction === "asc" ? ">" : "<";
      conditions.push(`${term.expr} ${strictOp} ?`);
      params.push(after.values[branch]!);
      branches.push({ conditions, params, orderBy: formatOrderBy(terms.slice(branch)) });
    }
  }
  return branches;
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

  /** Batch-hydrates full records for the given IDs in one indexed query. */
  getMany(agentIds: readonly string[]): Map<string, StoredAgentRecord> {
    if (agentIds.length === 0) return new Map();
    const uniqueIds = Array.from(new Set(agentIds));
    const records =
      uniqueIds.length === 1
        ? this.readRecords("SELECT id, record_json FROM agents WHERE id = ?", uniqueIds[0]!)
        : this.readRecords(
            "SELECT id, record_json FROM agents WHERE id IN (SELECT value FROM json_each(?))",
            JSON.stringify(uniqueIds),
          );
    return new Map(records.map((record) => [record.id, record]));
  }

  /**
   * Strictly bounded slim-row read ordered by `query.order` plus `id ASC`. Never selects
   * `record_json` as an output column and never performs tie-expansion queries.
   */
  queryRows(query: AgentRowQuery): AgentRowBatch {
    validateQueryLimit(query.limit);
    const terms = resolveOrderTerms(query.order);
    if (query.after) {
      validateQueryAfter(query.after, terms);
    }

    const where = buildAgentQueryWhere(query.filter);
    if (where.empty) {
      return { rows: [], endPosition: null };
    }

    const sortSelects = terms.map((term, index) => `${term.expr} AS sort_${index}`);
    const selectClause =
      "SELECT id, provider, cwd, workspace_id, title, last_status, internal, background, " +
      "archived_at, created_at, updated_at, last_activity_at, last_user_message_at, " +
      `${REQUIRES_ATTENTION_INT_SQL} AS requires_attention, ` +
      "CASE WHEN json_extract(record_json, '$.requiresAttention') = 1 " +
      "THEN json_extract(record_json, '$.attentionReason') ELSE NULL END AS attention_reason, " +
      "CASE WHEN json_extract(record_json, '$.requiresAttention') = 1 " +
      "THEN json_extract(record_json, '$.attentionTimestamp') ELSE NULL END AS attention_timestamp, " +
      "COALESCE(json_extract(record_json, '$.runtimeInfo.model'), json_extract(record_json, '$.config.model')) AS model, " +
      `${sortSelects.join(", ")} FROM agents WHERE `;

    // When `requiresAttention` is fixed by equality in `attention` order, omitting the constant
    // leading expression from `ORDER BY` lets SQLite stay on `idx_agents_attention` without a
    // `TEMP B-TREE` sort.
    const fixedAttentionTerm =
      query.order.kind === "attention" && typeof query.filter.requiresAttention === "boolean";
    let effectiveAfter = query.after;
    if (effectiveAfter && fixedAttentionTerm) {
      const fixedAttn = query.filter.requiresAttention ? 1 : 0;
      const afterAttn = Number(effectiveAfter.values[0]);
      if (fixedAttn > afterAttn) {
        return { rows: [], endPosition: null };
      }
      if (fixedAttn < afterAttn) {
        effectiveAfter = undefined;
      }
    }

    const fixedLeadingTerms = fixedAttentionTerm ? 1 : 0;
    const rawRows = this.database.read((sql) => {
      if (!effectiveAfter) {
        const orderBy = formatOrderBy(terms.slice(fixedLeadingTerms));
        return sql.all<QueryRawRow>(
          `${selectClause}${where.conditions.join(" AND ")} ORDER BY ${orderBy} LIMIT ?`,
          ...where.params,
          query.limit,
        );
      }

      const collected: QueryRawRow[] = [];
      const branches = buildPrefixSeekBranches(terms, effectiveAfter, fixedLeadingTerms);
      for (const branch of branches) {
        const remaining = query.limit - collected.length;
        if (remaining <= 0) break;
        const conditions = [...where.conditions, ...branch.conditions];
        const rows = sql.all<QueryRawRow>(
          `${selectClause}${conditions.join(" AND ")} ORDER BY ${branch.orderBy} LIMIT ?`,
          ...where.params,
          ...branch.params,
          remaining,
        );
        collected.push(...rows);
      }
      return collected;
    });

    const rows = rawRows.map((row) => toQueryRow(row, terms.length));
    const last = rows.at(-1);
    const endPosition =
      last && rows.length === query.limit ? { values: last.sortValues, id: last.id } : null;
    return { rows, endPosition };
  }

  /** Counts matching non-internal agents grouped by `workspace_id` without returning `record_json`. */
  countByWorkspace(filter: AgentQueryFilter): Map<string, number> {
    const where = buildAgentQueryWhere(filter);
    if (where.empty) return new Map();
    const rows = this.database.read((sql) =>
      sql.all<{ workspaceId: string; count: number }>(
        "SELECT workspace_id AS workspaceId, COUNT(*) AS count " +
          `FROM agents WHERE ${where.conditions.join(" AND ")} GROUP BY workspace_id`,
        ...where.params,
      ),
    );
    return new Map(rows.map((row) => [row.workspaceId, row.count]));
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
  readArchivedAgentUpdates(workspaceIds: readonly string[]) {
    return this.database.read((sql) =>
      sql.all<{ workspaceId: string; provider: string; updatedAt: string }>(
        `SELECT workspace_id AS workspaceId, provider, MAX(updated_at) AS updatedAt
         FROM agents
         WHERE workspace_id IN (SELECT value FROM json_each(?))
           AND archived_at IS NOT NULL AND internal = 0 AND background = 0
         GROUP BY workspace_id, provider`,
        JSON.stringify(workspaceIds),
      ),
    );
  }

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
