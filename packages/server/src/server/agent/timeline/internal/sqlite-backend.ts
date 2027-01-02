import { randomUUID } from "node:crypto";
import { timelineItemIdentity } from "@getpaseo/protocol/timeline-identity";
import {
  findTimelineTurnFooter,
  continuesMetricTurn,
  isTimelineTurnTrigger,
} from "@getpaseo/protocol/timeline-turn";
import type { AgentMetric, AgentTimelineItem } from "../../agent-sdk-types.js";
import {
  STREAMED_TEXT_TRUNCATED,
  appendStreamedTextState,
  extractStreamedText,
} from "../../agent-timeline-content.js";
import type {
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
  AgentTimelineRow,
} from "../../agent-timeline-store-types.js";
import { readLastAssistantMessage } from "../../assistant-message.js";
import {
  TimelineProjection,
  canContinueInterruptedReply,
  continuesInterruptedReply,
  foldTimelineRow,
  mergeAssistantEntries,
  type ProjectedTimelineRow,
  type TimelineRetirement,
  type TimelineSeqRange,
  type TimelineSourceRangeRow,
} from "../../timeline-projection.js";
import type { ProviderSubagentDescriptor } from "../../provider-subagents/store.js";
import type { DaemonDatabase, ReadSql, SchemaModule, WriteSql } from "../../../database/index.js";
import type {
  AgentTimelineBackend,
  ChildUpdatePlan,
  DeleteAgentRecord,
  CommittedTimelineEntry,
  DeliveryEvidence,
  DeliveryKeys,
  RetiredChildSelector,
  TimelineBackendAppendResult,
  TimelineBackendCommitProviderSwitchResult,
  TimelineBackendRetireResult,
  TimelineChild,
  TimelineEntry,
  TimelineHead,
  TimelineProviderSwitchIntent,
  TimelineRewindIntent,
  TimelineScope,
  TimelineSeed,
} from "./backend.js";
import {
  isPromptRow,
  UnknownTimelineError,
  type PromptRowsPage,
  type PromptTimelineRow,
} from "./backend.js";
import { fetchTimelinePage } from "./fetch-page.js";
import type { TimelinePageRowShape, TimelinePageSource } from "./page-selector.js";
import { buildSourceRow } from "./source-row.js";

/**
 * Tables of the timeline store. `timeline_rows` holds projected rows: `row` is the row's JSON,
 * with the text of streamed assistant and reasoning rows kept in `timeline_text` instead, one
 * chunk per source row, so a streamed chunk never rewrites the message. A chunk is stored as a JSON
 * string: node:sqlite reads a TEXT value only up to its first NUL, and a chunk can end inside a
 * surrogate pair, which UTF-8 cannot hold. `retired_by` is the seq of
 * the retirement that took the row out of the conversation. `span_start` marks rows that start a
 * source-coverage span (no earlier active row's `seq_end` reaches them). `identity_live` marks the
 * row an item identity's next update merges into. `timeline_source_ranges` maps every source seq
 * to its active row, or to none for retired rows and retirements. `timeline_retired_keys` holds the
 * turn ids and tool call ids late output is dropped for.
 */
const SCHEMA_V1 = `
CREATE TABLE timeline_scopes (
  id INTEGER PRIMARY KEY,
  agent_id TEXT NOT NULL,
  subagent_id TEXT,
  epoch TEXT NOT NULL,
  next_seq INTEGER NOT NULL,
  min_seq INTEGER NOT NULL,
  active_count INTEGER NOT NULL,
  active_max_seq_end INTEGER NOT NULL,
  retirement_count INTEGER NOT NULL,
  rewind TEXT,
  descriptor TEXT,
  child_retired INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX timeline_scopes_root ON timeline_scopes (agent_id) WHERE subagent_id IS NULL;
CREATE UNIQUE INDEX timeline_scopes_child ON timeline_scopes (agent_id, subagent_id)
  WHERE subagent_id IS NOT NULL;

CREATE TABLE timeline_rows (
  scope_id INTEGER NOT NULL REFERENCES timeline_scopes (id) ON DELETE CASCADE,
  seq_start INTEGER NOT NULL,
  seq_end INTEGER NOT NULL,
  retired_by INTEGER,
  span_start INTEGER NOT NULL,
  identity TEXT,
  identity_live INTEGER NOT NULL,
  turn_id TEXT,
  turn_trigger INTEGER NOT NULL,
  item_type TEXT NOT NULL,
  client_message_id TEXT,
  row TEXT NOT NULL,
  PRIMARY KEY (scope_id, seq_start)
);
CREATE INDEX timeline_rows_active ON timeline_rows (scope_id, seq_start) WHERE retired_by IS NULL;
CREATE INDEX timeline_rows_span ON timeline_rows (scope_id, seq_start)
  WHERE retired_by IS NULL AND span_start = 1;
CREATE INDEX timeline_rows_identity ON timeline_rows (scope_id, identity) WHERE identity_live = 1;
CREATE INDEX timeline_rows_turn ON timeline_rows (scope_id, turn_id, seq_start)
  WHERE retired_by IS NULL AND turn_id IS NOT NULL;
CREATE INDEX timeline_rows_type ON timeline_rows (scope_id, item_type, seq_start)
  WHERE retired_by IS NULL;
CREATE INDEX timeline_rows_client_message ON timeline_rows (scope_id, client_message_id)
  WHERE client_message_id IS NOT NULL;
CREATE INDEX timeline_rows_retired ON timeline_rows (scope_id, retired_by, seq_start)
  WHERE retired_by IS NOT NULL;

CREATE TABLE timeline_text (
  scope_id INTEGER NOT NULL REFERENCES timeline_scopes (id) ON DELETE CASCADE,
  seq_start INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  text_json TEXT NOT NULL,
  PRIMARY KEY (scope_id, seq_start, seq)
) WITHOUT ROWID;

CREATE TABLE timeline_source_ranges (
  scope_id INTEGER NOT NULL REFERENCES timeline_scopes (id) ON DELETE CASCADE,
  start_seq INTEGER NOT NULL,
  end_seq INTEGER NOT NULL,
  row_seq_start INTEGER,
  PRIMARY KEY (scope_id, start_seq)
) WITHOUT ROWID;

CREATE TABLE timeline_retirements (
  scope_id INTEGER NOT NULL REFERENCES timeline_scopes (id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  retire_from_seq INTEGER NOT NULL,
  PRIMARY KEY (scope_id, seq)
);

CREATE TABLE timeline_retired_keys (
  scope_id INTEGER NOT NULL REFERENCES timeline_scopes (id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  PRIMARY KEY (scope_id, kind, key)
);
`;

const SCHEMA_V2 = `
ALTER TABLE timeline_scopes ADD COLUMN provider_switch TEXT;
ALTER TABLE timeline_scopes ADD COLUMN active_segment_start_seq INTEGER NOT NULL DEFAULT 0;
`;

/** The timeline store's schema in the daemon database. */
export const timelineSchema: SchemaModule = {
  name: "timeline",
  migrations: [
    { up: (sql) => sql.exec(SCHEMA_V1) },
    { breaking: true, up: (sql) => sql.exec(SCHEMA_V2) },
  ],
};

interface ScopeRecord {
  id: number;
  epoch: string;
  next_seq: number;
  min_seq: number;
  active_count: number;
  active_max_seq_end: number;
  retirement_count: number;
  rewind: string | null;
  provider_switch: string | null;
  active_segment_start_seq: number;
  descriptor: string | null;
  child_retired: number;
}

interface RowRecord {
  seq_start: number;
  item_type: string;
  row: string;
}

/** The columns turn and message boundaries are decided on, without the row's payload. */
interface RowShape {
  seq_start: number;
  turn_id: string | null;
  turn_trigger: number;
  item_type: string;
}

interface SourceRangeRecord {
  start_seq: number;
  end_seq: number;
  row_seq_start: number | null;
}

interface RetirementRecord {
  seq: number;
  retire_from_seq: number;
}

const SCOPE_COLUMNS =
  "id, epoch, next_seq, min_seq, active_count, active_max_seq_end, retirement_count, rewind, " +
  "provider_switch, active_segment_start_seq, descriptor, child_retired";
const SHAPE_COLUMNS = "seq_start, turn_id, turn_trigger, item_type";
const ACTIVE = "scope_id = ? AND retired_by IS NULL";
/** SQLite reads a negative LIMIT as none. */
const NO_LIMIT = -1;

export const ROWS_BEFORE_UNBOUNDED_SQL =
  "SELECT seq_start, item_type, row FROM timeline_rows WHERE rowid IN (" +
  `SELECT rowid FROM timeline_rows WHERE ${ACTIVE} ORDER BY seq_start DESC LIMIT ?` +
  ") ORDER BY rowid ASC";
export const ROWS_BEFORE_SQL =
  "SELECT seq_start, item_type, row FROM timeline_rows WHERE rowid IN (" +
  `SELECT rowid FROM timeline_rows WHERE ${ACTIVE} AND seq_start < ? ORDER BY seq_start DESC LIMIT ?` +
  ") ORDER BY rowid ASC";
export const ROWS_AFTER_UNBOUNDED_SQL =
  `SELECT seq_start, item_type, row FROM timeline_rows WHERE ${ACTIVE} ` +
  "ORDER BY seq_start ASC LIMIT ?";
export const ROWS_AFTER_SQL =
  `SELECT seq_start, item_type, row FROM timeline_rows WHERE ${ACTIVE} ` +
  "AND seq_start > ? ORDER BY seq_start ASC LIMIT ?";

const LAST_REPLY_SQL =
  `SELECT seq_start FROM timeline_rows WHERE ${ACTIVE} ` +
  "AND item_type = 'assistant_message' ORDER BY seq_start DESC LIMIT 1";
// For a turn without a reply, SQLite would visit every reply in the chat, so the search is held
// between the turn's first and last row. The turn index alone would visit all the turn's tool calls.
const TURN_ROWS = `timeline_rows INDEXED BY timeline_rows_turn WHERE ${ACTIVE} AND turn_id = ?`;
const LAST_TURN_REPLY_SQL =
  `SELECT seq_start FROM timeline_rows INDEXED BY timeline_rows_type WHERE ${ACTIVE} ` +
  "AND item_type = 'assistant_message' AND turn_id = ? " +
  `AND seq_start >= (SELECT MIN(seq_start) FROM ${TURN_ROWS}) ` +
  `AND seq_start <= (SELECT MAX(seq_start) FROM ${TURN_ROWS}) ` +
  "ORDER BY seq_start DESC LIMIT 1";

const TRUNCATED_TEXT_MARKER_SEQ = Number.MAX_SAFE_INTEGER;

type TextItemType = "assistant_message" | "reasoning";

function isTextItemType(type: string): type is TextItemType {
  return type === "assistant_message" || type === "reasoning";
}

/** Ends every child still stored as running. `updatedAt` keeps the time of its last report. */
export function cancelRunningChildren(database: DaemonDatabase): void {
  database.write((sql) =>
    sql.run(
      "UPDATE timeline_scopes SET descriptor = json_set(descriptor, '$.status', 'canceled') " +
        "WHERE subagent_id IS NOT NULL AND json_extract(descriptor, '$.status') = 'running'",
    ),
  );
}

/** Durable backend: history lives in the daemon database and survives restarts. */
export class SqliteTimelineBackend implements AgentTimelineBackend {
  // Per-scope retained JSON content bytes per streamed text row (-1 = truncated marker recorded).
  // Updated only after a write transaction succeeds so rollbacks never drift.
  private readonly textContentBytes = new Map<number, Map<number, number>>();

  constructor(private readonly database: DaemonDatabase) {}

  private applyPendingTextBytes(scopeId: number, pending: Map<number, number>): void {
    if (pending.size === 0) return;
    let scopeBytes = this.textContentBytes.get(scopeId);
    if (!scopeBytes) {
      scopeBytes = new Map();
      this.textContentBytes.set(scopeId, scopeBytes);
    }
    for (const [seqStart, bytes] of pending) scopeBytes.set(seqStart, bytes);
  }

  private writeWithTextBudget<T>(
    scope: TimelineScope,
    fn: (sql: WriteSql, record: ScopeRecord, textBudgetState: TextBudgetState) => T,
  ): T {
    const pendingTextBytes = new Map<number, number>();
    const outcome = this.database.write((sql) => {
      const record = requireScope(sql, scope);
      const textBudgetState: TextBudgetState = {
        cached: this.textContentBytes.get(record.id),
        pending: pendingTextBytes,
      };
      return { scopeId: record.id, result: fn(sql, record, textBudgetState) };
    });
    this.applyPendingTextBytes(outcome.scopeId, pendingTextBytes);
    return outcome.result;
  }

  create(scope: TimelineScope, seed: TimelineSeed): TimelineHead {
    const { replacedId, head } = this.database.write((sql) => {
      const existing = findScope(sql, scope);
      return { replacedId: existing?.id ?? null, head: describe(createScope(sql, scope, seed)) };
    });
    if (replacedId !== null) this.textContentBytes.delete(replacedId);
    return head;
  }

  delete(scope: TimelineScope, deleteRecord?: DeleteAgentRecord): void {
    const deletedIds = this.database.write((sql) => {
      if (scope.subagentId === undefined) {
        const ids = sql
          .all<{ id: number }>("SELECT id FROM timeline_scopes WHERE agent_id = ?", scope.agentId)
          .map((row) => row.id);
        sql.run("DELETE FROM timeline_scopes WHERE agent_id = ?", scope.agentId);
        deleteRecord?.(this.database);
        return ids;
      }
      const existing = findScope(sql, scope);
      sql.run(
        "DELETE FROM timeline_scopes WHERE agent_id = ? AND subagent_id = ?",
        scope.agentId,
        scope.subagentId,
      );
      return existing ? [existing.id] : [];
    });
    for (const id of deletedIds) this.textContentBytes.delete(id);
  }

  head(scope: TimelineScope): TimelineHead | null {
    return this.database.read((sql) => {
      const record = findScope(sql, scope);
      return record ? describe(record) : null;
    });
  }

  append(scope: TimelineScope, entries: readonly TimelineEntry[]): TimelineBackendAppendResult {
    return this.writeWithTextBudget(scope, (sql, record, textBudgetState) => {
      const timestamp = new Date().toISOString();
      const committed = entries.map((entry) => {
        const row = buildSourceRow(entry, record.next_seq, timestamp);
        const seqStart = foldSourceRow(sql, record, row, textBudgetState);
        record.next_seq = row.seq + 1;
        if (record.min_seq === 0) record.min_seq = row.seq;
        return { row, seqStart };
      });
      saveScopeCounters(sql, record);
      // The rows are built for this call, so the caller can own them.
      return { committed, head: describe(record) };
    });
  }

  isRetired(scope: TimelineScope, entry: TimelineEntry): boolean {
    return this.database.read((sql) => {
      const { id } = requireScope(sql, scope);
      if (entry.turnId !== undefined && hasRetiredKey(sql, id, "turn", entry.turnId)) return true;
      const identity = timelineItemIdentity(entry.item);
      if (identity === null || findIdentityRow(sql, id, identity)) return false;
      return hasRetiredKey(sql, id, "identity", identity);
    });
  }

  promptRows(scope: TimelineScope, page?: PromptRowsPage): PromptTimelineRow[] {
    return this.database.read((sql) => {
      const { id } = requireScope(sql, scope);
      // A prompt's text is in its row; only streamed text rows keep chunks beside it.
      return sql
        .all<RowRecord>(
          `SELECT seq_start, item_type, row FROM timeline_rows WHERE ${ACTIVE} ` +
            "AND item_type = 'user_message' AND seq_start > ? ORDER BY seq_start LIMIT ?",
          id,
          page?.afterSeq ?? Number.MIN_SAFE_INTEGER,
          page?.limit ?? NO_LIMIT,
        )
        .map(parseRow)
        .filter(isPromptRow);
    });
  }

  setRewind(scope: TimelineScope, rewind: TimelineRewindIntent | null): TimelineHead {
    return this.database.write((sql) => {
      const record = requireScope(sql, scope);
      record.rewind = rewind ? JSON.stringify(rewind) : null;
      sql.run("UPDATE timeline_scopes SET rewind = ? WHERE id = ?", record.rewind, record.id);
      return describe(record);
    });
  }

  setProviderSwitch(
    scope: TimelineScope,
    providerSwitch: TimelineProviderSwitchIntent | null,
  ): TimelineHead {
    return this.database.write((sql) => {
      const record = requireScope(sql, scope);
      record.provider_switch = providerSwitch ? JSON.stringify(providerSwitch) : null;
      sql.run(
        "UPDATE timeline_scopes SET provider_switch = ? WHERE id = ?",
        record.provider_switch,
        record.id,
      );
      return describe(record);
    });
  }

  commitProviderSwitch(
    scope: TimelineScope,
    input: {
      markerEntry: TimelineEntry;
      nextIntent: TimelineProviderSwitchIntent | null;
    },
  ): TimelineBackendCommitProviderSwitchResult {
    return this.writeWithTextBudget(scope, (sql, record, textBudgetState) => {
      const timestamp = new Date().toISOString();
      const row = buildSourceRow(input.markerEntry, record.next_seq, timestamp);
      foldSourceRow(sql, record, row, textBudgetState);
      record.next_seq = row.seq + 1;
      if (record.min_seq === 0) record.min_seq = row.seq;
      record.provider_switch = input.nextIntent
        ? JSON.stringify({ ...input.nextIntent, markerSeq: row.seq })
        : null;
      saveScopeCounters(sql, record);
      sql.run(
        "UPDATE timeline_scopes SET provider_switch = ? WHERE id = ?",
        record.provider_switch,
        record.id,
      );
      return { row, head: describe(record) };
    });
  }

  retire(
    scope: TimelineScope,
    input: { retireFromSeq: number; selectChildren: RetiredChildSelector },
  ): TimelineBackendRetireResult {
    const outcome = this.database.write((sql) => {
      const record = requireScope(sql, scope);
      const retirement: TimelineRetirement = {
        seq: record.next_seq,
        retireFromSeq: input.retireFromSeq,
      };
      const retiredRows = readActiveRows(sql, record.id, { fromSeq: input.retireFromSeq });
      sql.run(
        "UPDATE timeline_rows SET retired_by = ?, identity_live = 0 " +
          `WHERE ${ACTIVE} AND seq_start >= ?`,
        retirement.seq,
        record.id,
        input.retireFromSeq,
      );
      for (const row of retiredRows) {
        if (row.item.type === "tool_call") {
          addRetiredKey(sql, record.id, "identity", row.item.callId);
        }
        if (
          row.turnId !== undefined &&
          !hasActiveTurn(sql, record.id, row.turnId, record.active_segment_start_seq)
        ) {
          addRetiredKey(sql, record.id, "turn", row.turnId);
        }
      }
      // Ranges of the retired rows stay covered, without a row. They start at or after their row.
      sql.run(
        "UPDATE timeline_source_ranges SET row_seq_start = NULL " +
          "WHERE scope_id = ? AND start_seq >= ? AND row_seq_start >= ?",
        record.id,
        input.retireFromSeq,
        input.retireFromSeq,
      );
      sql.run(
        "INSERT INTO timeline_source_ranges (scope_id, start_seq, end_seq, row_seq_start) " +
          "VALUES (?, ?, ?, NULL)",
        record.id,
        retirement.seq,
        retirement.seq,
      );
      sql.run(
        "INSERT INTO timeline_retirements (scope_id, seq, retire_from_seq) VALUES (?, ?, ?)",
        record.id,
        retirement.seq,
        retirement.retireFromSeq,
      );
      const retiredChildIds = [
        ...input.selectChildren(retiredRows, listChildren(sql, scope.agentId)),
      ];
      for (const subagentId of retiredChildIds) {
        sql.run(
          "UPDATE timeline_scopes SET child_retired = 1 WHERE agent_id = ? AND subagent_id = ?",
          scope.agentId,
          subagentId,
        );
      }
      record.next_seq = retirement.seq + 1;
      if (record.min_seq === 0) record.min_seq = retirement.seq;
      record.retirement_count += 1;
      record.active_count -= retiredRows.length;
      record.active_max_seq_end = activeMaxSeqEnd(sql, record.id);
      record.rewind = null;
      saveScopeCounters(sql, record);
      sql.run("UPDATE timeline_scopes SET rewind = NULL WHERE id = ?", record.id);
      return {
        scopeId: record.id,
        result: { retirement, retiredRows, retiredChildIds, head: describe(record) },
      };
    });
    const scopeBytes = this.textContentBytes.get(outcome.scopeId);
    if (scopeBytes) {
      for (const row of outcome.result.retiredRows) scopeBytes.delete(row.seqStart);
    }
    return outcome.result;
  }

  children(agentId: string): TimelineChild[] {
    return this.database.read((sql) => listChildren(sql, agentId));
  }

  child(scope: TimelineScope): TimelineChild | null {
    if (scope.subagentId === undefined) return null;
    const subagentId = scope.subagentId;
    return this.database.read((sql) => {
      const record = findScope(sql, scope);
      return record ? toChild(subagentId, record) : null;
    });
  }

  setChild(scope: TimelineScope, descriptor: ProviderSubagentDescriptor): void {
    this.database.write((sql) => {
      const record = findScope(sql, scope) ?? createScope(sql, scope, {});
      sql.run(
        "UPDATE timeline_scopes SET descriptor = ? WHERE id = ?",
        JSON.stringify(descriptor),
        record.id,
      );
    });
  }

  updateChildren<T>(
    agentId: string,
    update: (children: readonly TimelineChild[]) => ChildUpdatePlan<T>,
  ): T {
    return this.database.write((sql) => {
      const { updates, result } = update(
        listChildren(sql, agentId).filter((child) => !child.retired),
      );
      for (const entry of updates) {
        sql.run(
          "UPDATE timeline_scopes SET descriptor = ? WHERE agent_id = ? AND subagent_id = ? AND child_retired = 0",
          JSON.stringify(entry.descriptor),
          agentId,
          entry.subagentId,
        );
      }
      return result;
    });
  }

  attachProviderMessageId(
    scope: TimelineScope,
    clientMessageId: string,
    providerMessageId: string,
    options?: { providerPromptText?: string },
  ): AgentTimelineRow | null {
    return this.database.write((sql) => {
      const { id } = requireScope(sql, scope);
      const record = findSubmittedPromptRecord(sql, id, clientMessageId);
      if (!record) return null;
      const row = {
        ...parseRow(record),
        providerMessageId,
        ...(options?.providerPromptText !== undefined
          ? { providerPromptText: options.providerPromptText }
          : {}),
      };
      saveRow(sql, id, row);
      return row;
    });
  }

  stampTurnMetrics(
    scope: TimelineScope,
    metrics: AgentMetric[],
    options?: { turnId?: string },
  ): ProjectedTimelineRow | null {
    return this.database.write((sql) => {
      const { id, active_segment_start_seq } = requireScope(sql, scope);
      const footer = turnFooterSeq(sql, id, options?.turnId, active_segment_start_seq);
      if (footer === null) return null;
      const record = sql.get<RowRecord>(
        "SELECT seq_start, item_type, row FROM timeline_rows WHERE scope_id = ? AND seq_start = ?",
        id,
        footer,
      )!;
      const row = { ...parseRow(record), turnMetrics: metrics };
      saveRow(sql, id, row);
      return withText(sql, id, row);
    });
  }

  findSubmittedPrompt(scope: TimelineScope, clientMessageId: string): AgentTimelineRow | null {
    return this.database.read((sql) => {
      const { id } = requireScope(sql, scope);
      const record = findSubmittedPromptRecord(sql, id, clientMessageId);
      return record ? parseRow(record) : null;
    });
  }

  findDeliveryEvidence(scope: TimelineScope, keys: DeliveryKeys): DeliveryEvidence {
    return this.database.read((sql) => {
      const { id } = requireScope(sql, scope);
      const messageIds = JSON.stringify(keys.messageIds);
      const prompts = sql.all<DeliveryRecord>(
        FIND_DELIVERED_PROMPTS_SQL,
        id,
        messageIds,
        messageIds,
      );
      const calls = sql.all<DeliveryRecord>(
        FIND_DELIVERED_TOOL_CALLS_SQL,
        id,
        JSON.stringify(keys.callIds),
      );
      const last = sql.get<DeliveryRecord>(FIND_LAST_PROMPT_SQL, id);
      return {
        matches: [...prompts, ...calls]
          .sort((a, b) => a.seq_start - b.seq_start)
          .map((record) => parseRow(record).item),
        lastPrompt: last ? (parseRow(last).item as DeliveryEvidence["lastPrompt"]) : null,
      };
    });
  }

  fetch(scope: TimelineScope, options: AgentTimelineFetchOptions): AgentTimelineFetchResult {
    return this.database.read((sql) => {
      const record = requireScope(sql, scope);
      return fetchTimelinePage({
        history: {
          epoch: record.epoch,
          minSeq: record.min_seq,
          nextSeq: record.next_seq,
          size: record.active_count,
          retirementCount: record.retirement_count,
          activeSegmentStartSeq: record.active_segment_start_seq,
        },
        options,
        source: createSqlitePageSource(sql, record),
      });
    });
  }

  rowsBefore(
    scope: TimelineScope,
    options: { beforeSeq?: number; limit: number },
  ): ProjectedTimelineRow[] {
    return this.database.read((sql) => {
      const { id } = requireScope(sql, scope);
      const limit = Math.max(0, Math.floor(options.limit));
      if (limit === 0) return [];
      const records =
        options.beforeSeq === undefined
          ? sql.all<RowRecord>(ROWS_BEFORE_UNBOUNDED_SQL, id, limit)
          : sql.all<RowRecord>(ROWS_BEFORE_SQL, id, options.beforeSeq, limit);
      for (let i = 1; i < records.length; i += 1) {
        if (records[i]!.seq_start < records[i - 1]!.seq_start) {
          records.sort((a, b) => a.seq_start - b.seq_start);
          break;
        }
      }
      const hydrated = hydrateTextRowsInRange(sql, id, records);
      hydrated.reverse();
      return hydrated;
    });
  }

  rowsAfter(
    scope: TimelineScope,
    options: { afterSeq?: number; limit: number },
  ): ProjectedTimelineRow[] {
    return this.database.read((sql) => {
      const { id } = requireScope(sql, scope);
      const limit = Math.max(0, Math.floor(options.limit));
      if (limit === 0) return [];
      const records =
        options.afterSeq === undefined
          ? sql.all<RowRecord>(ROWS_AFTER_UNBOUNDED_SQL, id, limit)
          : sql.all<RowRecord>(ROWS_AFTER_SQL, id, options.afterSeq, limit);
      return hydrateTextRowsInRange(sql, id, records);
    });
  }

  lastItem(scope: TimelineScope): AgentTimelineItem | null {
    return this.database.read((sql) => {
      const record = requireScope(sql, scope);
      const last = lastSourceRange(sql, record.id);
      if (!last || last.end_seq !== record.next_seq - 1 || last.row_seq_start === null) return null;
      return readRow(sql, record.id, last.row_seq_start).item;
    });
  }

  walkActiveCommitsBack(
    scope: TimelineScope,
    visit: (entry: CommittedTimelineEntry) => boolean,
  ): void {
    this.database.read((sql) => {
      const scopeRecord = requireScope(sql, scope);
      if (scopeRecord.active_max_seq_end <= 0) return;
      const records = sql.iterate<RowRecord & { seq_end: number }>(
        "SELECT r.seq_start, r.seq_end, r.item_type, r.row " +
          "FROM timeline_source_ranges sr " +
          "JOIN timeline_rows r " +
          "  ON r.scope_id = sr.scope_id " +
          " AND r.seq_start = sr.row_seq_start " +
          " AND r.retired_by IS NULL " +
          "WHERE sr.scope_id = ? AND sr.start_seq <= ? " +
          "ORDER BY sr.start_seq DESC",
        scopeRecord.id,
        scopeRecord.active_max_seq_end,
      );
      const visitedRows = new Set<number>();
      for (const record of records) {
        if (visitedRows.has(record.seq_start)) continue;
        visitedRows.add(record.seq_start);
        const item = withText(sql, scopeRecord.id, parseRow(record)).item;
        if (visit({ seq: record.seq_end, item }) === false) break;
      }
    });
  }

  lastAssistantMessage(scope: TimelineScope, turnId?: string): string | null {
    return this.database.read((sql) => {
      const { id } = requireScope(sql, scope);
      const last =
        turnId === undefined
          ? sql.get<{ seq_start: number }>(LAST_REPLY_SQL, id)
          : sql.get<{ seq_start: number }>(LAST_TURN_REPLY_SQL, id, turnId, id, turnId, id, turnId);
      if (!last) return null;
      const records = sql.iterate<Pick<RowRecord, "item_type" | "row">>(
        `SELECT item_type, row FROM timeline_rows WHERE ${ACTIVE} ` +
          "AND seq_start <= ? ORDER BY seq_start DESC",
        id,
        last.seq_start,
      );
      function* newestFirst() {
        for (const record of records) {
          if (record.item_type !== "assistant_message" && record.item_type !== "notification")
            break;
          yield parseRow(record);
        }
      }
      return readLastAssistantMessage(newestFirst(), (row) =>
        extractStreamedText(withText(sql, id, row).item),
      );
    });
  }

  /** Retired rows, oldest retirement first. Not part of the backend contract; tests read it. */
  retiredRows(scope: TimelineScope): ProjectedTimelineRow[] {
    return this.database.read((sql) => {
      const { id } = requireScope(sql, scope);
      return sql
        .all<RowRecord>(
          "SELECT seq_start, item_type, row FROM timeline_rows " +
            "WHERE scope_id = ? AND retired_by IS NOT NULL ORDER BY retired_by, seq_start",
          id,
        )
        .map((record) => withText(sql, id, parseRow(record)));
    });
  }
}

function describe(record: ScopeRecord): TimelineHead {
  return {
    epoch: record.epoch,
    seq: record.next_seq - 1,
    size: record.active_count,
    retirementCount: record.retirement_count,
    activeSegmentStartSeq: record.active_segment_start_seq,
    rewind: record.rewind ? (JSON.parse(record.rewind) as TimelineRewindIntent) : null,
    providerSwitch: record.provider_switch
      ? (JSON.parse(record.provider_switch) as TimelineProviderSwitchIntent)
      : null,
  };
}

function toChild(subagentId: string, record: ScopeRecord): TimelineChild {
  return {
    subagentId,
    descriptor: record.descriptor
      ? (JSON.parse(record.descriptor) as ProviderSubagentDescriptor)
      : null,
    retired: record.child_retired === 1,
  };
}

function findScope(sql: ReadSql, scope: TimelineScope): ScopeRecord | undefined {
  return scope.subagentId === undefined
    ? sql.get<ScopeRecord>(
        `SELECT ${SCOPE_COLUMNS} FROM timeline_scopes WHERE agent_id = ? AND subagent_id IS NULL`,
        scope.agentId,
      )
    : sql.get<ScopeRecord>(
        `SELECT ${SCOPE_COLUMNS} FROM timeline_scopes WHERE agent_id = ? AND subagent_id = ?`,
        scope.agentId,
        scope.subagentId,
      );
}

function requireScope(sql: ReadSql, scope: TimelineScope): ScopeRecord {
  const record = findScope(sql, scope);
  if (!record) throw new UnknownTimelineError(scope);
  return record;
}

function listChildren(sql: ReadSql, agentId: string): TimelineChild[] {
  return sql
    .all<ScopeRecord & { subagent_id: string }>(
      `SELECT ${SCOPE_COLUMNS}, subagent_id FROM timeline_scopes ` +
        "WHERE agent_id = ? AND subagent_id IS NOT NULL",
      agentId,
    )
    .map((record) => toChild(record.subagent_id, record));
}

/** Replaces the scope's history, leaving a root's children as they are. */
function createScope(sql: WriteSql, scope: TimelineScope, seed: TimelineSeed): ScopeRecord {
  const existing = findScope(sql, scope);
  if (existing) sql.run("DELETE FROM timeline_scopes WHERE id = ?", existing.id);
  const timestamp = seed.timestamp ?? new Date().toISOString();
  const startSeq = seed.nextSeq ?? 1;
  const sourceRows = seed.rows?.length
    ? seed.rows.map((row) => ({ ...row }))
    : (seed.entries ?? []).map((entry, index) =>
        buildSourceRow(entry, startSeq + index, timestamp),
      );
  const nextSeq = sourceRows.reduce((next, row) => Math.max(next, row.seq + 1), startSeq);
  // A seed is already in memory; projecting it there reuses the projection's seeding rules.
  const projection = new TimelineProjection(sourceRows);
  const rows = projection.getRows();
  const activeSegmentStartSeq = projection.getActiveSegmentStartSeq();
  const record: ScopeRecord = {
    id: 0,
    epoch: seed.epoch ?? randomUUID(),
    next_seq: nextSeq,
    min_seq: rows[0]?.seqStart ?? 0,
    active_count: rows.length,
    active_max_seq_end: 0,
    retirement_count: 0,
    rewind: null,
    provider_switch: null,
    active_segment_start_seq: activeSegmentStartSeq,
    descriptor: null,
    child_retired: 0,
  };
  record.id = sql.get<{ id: number }>(
    "INSERT INTO timeline_scopes (agent_id, subagent_id, epoch, next_seq, min_seq, " +
      "active_count, active_max_seq_end, retirement_count, active_segment_start_seq) " +
      "VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?) RETURNING id",
    scope.agentId,
    scope.subagentId ?? null,
    record.epoch,
    record.next_seq,
    record.min_seq,
    record.active_count,
    record.active_segment_start_seq,
  )!.id;
  const liveIdentityAt = new Map<string, number>();
  for (const row of rows) {
    const identity = timelineItemIdentity(row.item);
    if (identity !== null) {
      if (row.item.type === "tool_call" && row.seqStart <= activeSegmentStartSeq) continue;
      liveIdentityAt.set(identity, row.seqStart);
    }
  }
  const ranges: (TimelineSeqRange & { rowSeqStart: number })[] = [];
  for (const row of rows) {
    const identity = timelineItemIdentity(row.item);
    insertRow(sql, record.id, row, {
      spanStart: record.active_max_seq_end < row.seqStart,
      identityLive: identity !== null && liveIdentityAt.get(identity) === row.seqStart,
    });
    if (isTextItemType(row.item.type)) insertText(sql, record.id, row.seqStart, row.seqStart, row);
    record.active_max_seq_end = Math.max(record.active_max_seq_end, row.seqEnd);
    for (const range of row.sourceSeqRanges) ranges.push({ ...range, rowSeqStart: row.seqStart });
  }
  ranges.sort((left, right) => left.startSeq - right.startSeq);
  for (const range of ranges) {
    insertSourceRange(sql, record.id, range.startSeq, range.endSeq, range.rowSeqStart);
  }
  saveScopeCounters(sql, record);
  return record;
}

/**
 * Folds one source row into the stored projection, mirroring `TimelineProjection.append`.
 * Returns the canonical stored row anchor (`seq_start`) that absorbed `row`.
 */
function foldSourceRow(
  sql: WriteSql,
  record: ScopeRecord,
  row: AgentTimelineRow,
  textBudgetState: TextBudgetState,
): number {
  const identity = timelineItemIdentity(row.item);
  const identityRecord = identity === null ? undefined : findIdentityRow(sql, record.id, identity);
  if (identityRecord) {
    const fold = foldTimelineRow({
      row,
      identityRow: parseRow(identityRecord),
      lastRow: undefined,
    });
    if (fold.kind === "identity") {
      saveRow(sql, record.id, fold.row);
      // Rows the longer coverage now reaches no longer start a span.
      sql.run(
        `UPDATE timeline_rows SET span_start = 0 WHERE ${ACTIVE} AND span_start = 1 ` +
          "AND seq_start > ? AND seq_start <= ?",
        record.id,
        fold.row.seqStart,
        fold.row.seqEnd,
      );
      coverSourceSeq(sql, record, row.seq, fold.row);
      return fold.row.seqStart;
    }
  }
  const lastRow = isTextItemType(row.item.type) ? lastActiveTextRow(sql, record.id) : undefined;
  const fold = foldTimelineRow({ row, identityRow: undefined, lastRow });
  if (fold.kind === "adjacent") {
    // `lastRow` has no text, so the merged text is this chunk alone.
    appendBoundedText(
      sql,
      record.id,
      fold.row,
      row.seq,
      extractStreamedText(fold.row.item),
      false,
      textBudgetState,
    );
    saveRow(sql, record.id, fold.row);
    coverSourceSeq(sql, record, row.seq, fold.row);
    return fold.row.seqStart;
  }
  const continuingAssistant = canContinueInterruptedReply(fold.row.item)
    ? findContinuingAssistantRow(sql, record.id, fold.row)
    : undefined;
  if (continuingAssistant) {
    const merged = mergeAssistantEntries(continuingAssistant, fold.row);
    const updated: ProjectedTimelineRow = { ...merged, seq: merged.seqEnd };
    // `continuingAssistant` has no text, so `updated` carries only the new chunk.
    appendBoundedText(
      sql,
      record.id,
      updated,
      row.seq,
      extractStreamedText(updated.item),
      false,
      textBudgetState,
    );
    saveRow(sql, record.id, updated);
    sql.run(
      `UPDATE timeline_rows SET span_start = 0 WHERE ${ACTIVE} AND span_start = 1 ` +
        "AND seq_start > ? AND seq_start <= ?",
      record.id,
      updated.seqStart,
      updated.seqEnd,
    );
    coverSourceSeq(sql, record, row.seq, updated);
    return updated.seqStart;
  }
  if (fold.row.item.type === "provider_switch") {
    record.active_segment_start_seq = fold.row.seqStart;
    sql.run(
      "UPDATE timeline_rows SET identity_live = 0 " +
        "WHERE scope_id = ? AND identity_live = 1 AND item_type = 'tool_call'",
      record.id,
    );
    sql.run("DELETE FROM timeline_retired_keys WHERE scope_id = ?", record.id);
  }
  if (identity !== null) {
    sql.run(
      "UPDATE timeline_rows SET identity_live = 0 " +
        "WHERE scope_id = ? AND identity = ? AND identity_live = 1",
      record.id,
      identity,
    );
  }
  insertRow(sql, record.id, fold.row, {
    spanStart: record.active_max_seq_end < fold.row.seqStart,
    identityLive: identity !== null,
  });
  if (isTextItemType(fold.row.item.type)) {
    appendBoundedText(
      sql,
      record.id,
      fold.row,
      row.seq,
      extractStreamedText(fold.row.item),
      true,
      textBudgetState,
    );
  }
  record.active_count += 1;
  coverSourceSeq(sql, record, row.seq, fold.row);
  return fold.row.seqStart;
}

/** Records that `seq` is covered by `row`, extending the last source range when contiguous. */
function coverSourceSeq(
  sql: WriteSql,
  record: ScopeRecord,
  seq: number,
  row: ProjectedTimelineRow,
): void {
  record.active_max_seq_end = Math.max(record.active_max_seq_end, row.seqEnd);
  const last = lastSourceRange(sql, record.id);
  if (last && last.row_seq_start === row.seqStart && last.end_seq + 1 === seq) {
    sql.run(
      "UPDATE timeline_source_ranges SET end_seq = ? WHERE scope_id = ? AND start_seq = ?",
      seq,
      record.id,
      last.start_seq,
    );
    return;
  }
  insertSourceRange(sql, record.id, seq, seq, row.seqStart);
}

function lastSourceRange(sql: ReadSql, scopeId: number): SourceRangeRecord | undefined {
  return sql.get<SourceRangeRecord>(
    "SELECT start_seq, end_seq, row_seq_start FROM timeline_source_ranges " +
      "WHERE scope_id = ? ORDER BY start_seq DESC LIMIT 1",
    scopeId,
  );
}

function insertSourceRange(
  sql: WriteSql,
  scopeId: number,
  startSeq: number,
  endSeq: number,
  rowSeqStart: number | null,
): void {
  sql.run(
    "INSERT INTO timeline_source_ranges (scope_id, start_seq, end_seq, row_seq_start) " +
      "VALUES (?, ?, ?, ?)",
    scopeId,
    startSeq,
    endSeq,
    rowSeqStart,
  );
}

function saveScopeCounters(sql: WriteSql, record: ScopeRecord): void {
  sql.run(
    "UPDATE timeline_scopes SET next_seq = ?, min_seq = ?, active_count = ?, " +
      "active_max_seq_end = ?, retirement_count = ?, active_segment_start_seq = ? WHERE id = ?",
    record.next_seq,
    record.min_seq,
    record.active_count,
    record.active_max_seq_end,
    record.retirement_count,
    record.active_segment_start_seq,
    record.id,
  );
}

/** The highest `seq_end` of the active rows: the end of the last span. */
function activeMaxSeqEnd(sql: ReadSql, scopeId: number): number {
  const lastSpan = sql.get<{ seq_start: number }>(
    `SELECT seq_start FROM timeline_rows WHERE ${ACTIVE} AND span_start = 1 ` +
      "ORDER BY seq_start DESC LIMIT 1",
    scopeId,
  );
  if (!lastSpan) return 0;
  return sql.get<{ max: number }>(
    `SELECT MAX(seq_end) AS max FROM timeline_rows WHERE ${ACTIVE} AND seq_start >= ?`,
    scopeId,
    lastSpan.seq_start,
  )!.max;
}

/** The row JSON, with a streamed text row's text left out; the text lives in `timeline_text`. */
function encodeRow(row: ProjectedTimelineRow): string {
  if (!isTextItemType(row.item.type)) return JSON.stringify(row);
  return JSON.stringify({ ...row, item: { ...row.item, text: "" } });
}

function insertRow(
  sql: WriteSql,
  scopeId: number,
  row: ProjectedTimelineRow,
  flags: { spanStart: boolean; identityLive: boolean },
): void {
  sql.run(
    "INSERT INTO timeline_rows (scope_id, seq_start, seq_end, retired_by, span_start, identity, " +
      "identity_live, turn_id, turn_trigger, item_type, client_message_id, row) " +
      "VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)",
    scopeId,
    row.seqStart,
    row.seqEnd,
    flags.spanStart ? 1 : 0,
    timelineItemIdentity(row.item),
    flags.identityLive ? 1 : 0,
    row.turnId ?? null,
    isTimelineTurnTrigger(row.item) ? 1 : 0,
    row.item.type,
    row.item.type === "user_message" ? (row.item.clientMessageId ?? null) : null,
    encodeRow(row),
  );
}

/** Rewrites an existing row's payload and the columns an update can change. */
function saveRow(sql: WriteSql, scopeId: number, row: ProjectedTimelineRow): void {
  sql.run(
    "UPDATE timeline_rows SET seq_end = ?, turn_id = ?, turn_trigger = ?, row = ? " +
      "WHERE scope_id = ? AND seq_start = ?",
    row.seqEnd,
    row.turnId ?? null,
    isTimelineTurnTrigger(row.item) ? 1 : 0,
    encodeRow(row),
    scopeId,
    row.seqStart,
  );
}

function insertText(
  sql: WriteSql,
  scopeId: number,
  seqStart: number,
  seq: number,
  row: ProjectedTimelineRow,
): void {
  insertTextValue(sql, scopeId, seqStart, seq, extractStreamedText(row.item));
}

function insertTextValue(
  sql: WriteSql,
  scopeId: number,
  seqStart: number,
  seq: number,
  text: string,
): void {
  sql.run(
    "INSERT INTO timeline_text (scope_id, seq_start, seq, text_json) VALUES (?, ?, ?, ?)",
    scopeId,
    seqStart,
    seq,
    JSON.stringify(text),
  );
}

function hasTextTruncationMarker(sql: ReadSql, scopeId: number, seqStart: number): boolean {
  return (
    sql.get(
      "SELECT 1 FROM timeline_text WHERE scope_id = ? AND seq_start = ? AND seq = ?",
      scopeId,
      seqStart,
      TRUNCATED_TEXT_MARKER_SEQ,
    ) !== undefined
  );
}

interface TextBudgetState {
  cached: Map<number, number> | undefined;
  pending: Map<number, number>;
}

function loadTextUsedBytes(
  sql: ReadSql,
  scopeId: number,
  seqStart: number,
  textBudgetState: TextBudgetState,
): number {
  const pending = textBudgetState.pending.get(seqStart);
  if (pending !== undefined) return pending;
  const cached = textBudgetState.cached?.get(seqStart);
  if (cached !== undefined) return cached;
  if (hasTextTruncationMarker(sql, scopeId, seqStart)) {
    textBudgetState.pending.set(seqStart, STREAMED_TEXT_TRUNCATED);
    return STREAMED_TEXT_TRUNCATED;
  }
  return sql.get<{ used: number }>(
    "SELECT COALESCE(SUM(octet_length(text_json) - 2), 0) AS used " +
      "FROM timeline_text WHERE scope_id = ? AND seq_start = ?",
    scopeId,
    seqStart,
  )!.used;
}

function appendBoundedText(
  sql: WriteSql,
  scopeId: number,
  row: ProjectedTimelineRow,
  seq: number,
  chunk: string,
  isNew: boolean,
  textBudgetState: TextBudgetState,
): void {
  if (row.item.type !== "assistant_message" && row.item.type !== "reasoning") return;
  const previousBytes = isNew ? 0 : loadTextUsedBytes(sql, scopeId, row.seqStart, textBudgetState);
  if (previousBytes === STREAMED_TEXT_TRUNCATED) return;
  const state = appendStreamedTextState({
    item: row.item,
    chunk,
    previousBytes,
  });
  if (state.text.length > 0 || !state.truncated) {
    insertTextValue(sql, scopeId, row.seqStart, seq, state.text);
  }
  if (state.truncated) {
    insertTextValue(sql, scopeId, row.seqStart, TRUNCATED_TEXT_MARKER_SEQ, state.marker);
  }
  textBudgetState.pending.set(row.seqStart, state.nextBytes);
}

function parseRow(record: Pick<RowRecord, "row">): ProjectedTimelineRow {
  return JSON.parse(record.row) as ProjectedTimelineRow;
}

/** Fills a parsed text row's text from its chunks. */
function withText(sql: ReadSql, scopeId: number, row: ProjectedTimelineRow): ProjectedTimelineRow {
  if (row.item.type !== "assistant_message" && row.item.type !== "reasoning") return row;
  const text = sql
    .all<{ text_json: string }>(
      "SELECT text_json FROM timeline_text WHERE scope_id = ? AND seq_start = ? ORDER BY seq",
      scopeId,
      row.seqStart,
    )
    .map((chunk) => JSON.parse(chunk.text_json) as string)
    .join("");
  return { ...row, item: { ...row.item, text } };
}

function readRow(sql: ReadSql, scopeId: number, seqStart: number): ProjectedTimelineRow {
  const record = sql.get<RowRecord>(
    "SELECT seq_start, item_type, row FROM timeline_rows WHERE scope_id = ? AND seq_start = ?",
    scopeId,
    seqStart,
  )!;
  return withText(sql, scopeId, parseRow(record));
}

interface TextChunk {
  seq_start: number;
  text_json: string;
}

/** Hydrates streamed text rows in one bounded `timeline_text` scan for ascending `records`. */
function hydrateTextRowsInRange(
  sql: ReadSql,
  scopeId: number,
  records: RowRecord[],
): ProjectedTimelineRow[] {
  let firstTextSeq: number | undefined;
  let lastTextSeq: number | undefined;
  for (const record of records) {
    if (!isTextItemType(record.item_type)) continue;
    if (firstTextSeq === undefined) firstTextSeq = record.seq_start;
    lastTextSeq = record.seq_start;
  }
  if (firstTextSeq === undefined || lastTextSeq === undefined) {
    return records.map(parseRow);
  }
  const chunks = sql
    .iterate<TextChunk>(
      "SELECT seq_start, text_json FROM timeline_text " +
        "WHERE scope_id = ? AND seq_start >= ? AND seq_start <= ? " +
        "ORDER BY seq_start, seq",
      scopeId,
      firstTextSeq,
      lastTextSeq,
    )
    [Symbol.iterator]();
  try {
    let chunk = chunks.next();
    return records.map((record) => {
      const row = parseRow(record);
      if (row.item.type !== "assistant_message" && row.item.type !== "reasoning") return row;
      while (!chunk.done && chunk.value.seq_start < row.seqStart) {
        chunk = chunks.next();
      }
      if (chunk.done || chunk.value.seq_start !== row.seqStart) {
        row.item.text = "";
        return row;
      }
      const first = JSON.parse(chunk.value.text_json) as string;
      chunk = chunks.next();
      if (chunk.done || chunk.value.seq_start !== row.seqStart) {
        row.item.text = first;
        return row;
      }
      const parts: string[] = [first];
      while (!chunk.done && chunk.value.seq_start === row.seqStart) {
        parts.push(JSON.parse(chunk.value.text_json) as string);
        chunk = chunks.next();
      }
      row.item.text = parts.join("");
      return row;
    });
  } finally {
    chunks.return?.();
  }
}

/** Active rows anchored in `[fromSeq, beforeSeq)`, in display order. */
function readActiveRows(
  sql: ReadSql,
  scopeId: number,
  range: { fromSeq?: number; beforeSeq?: number },
): ProjectedTimelineRow[] {
  const records = sql.all<RowRecord>(
    `SELECT seq_start, item_type, row FROM timeline_rows WHERE ${ACTIVE} ` +
      "AND seq_start >= ? AND seq_start < ? ORDER BY seq_start",
    scopeId,
    range.fromSeq ?? Number.MIN_SAFE_INTEGER,
    range.beforeSeq ?? Number.MAX_SAFE_INTEGER,
  );
  return hydrateTextRowsInRange(sql, scopeId, records);
}

/** The last active row when it is a streamed text row, without its text. */
function lastActiveTextRow(sql: ReadSql, scopeId: number): ProjectedTimelineRow | undefined {
  // The payload of any other row type is not read.
  const last = sql.get<{ row: string | null }>(
    "SELECT CASE WHEN item_type IN ('assistant_message', 'reasoning') THEN row END AS row " +
      `FROM timeline_rows WHERE ${ACTIVE} ORDER BY seq_start DESC LIMIT 1`,
    scopeId,
  );
  return last?.row ? parseRow({ row: last.row }) : undefined;
}

const INTERVENING_SOURCE_RANGES_SQL =
  "SELECT s.start_seq, s.end_seq, r.row " +
  "FROM timeline_source_ranges s " +
  "LEFT JOIN timeline_rows r " +
  "  ON r.scope_id = s.scope_id AND r.seq_start = s.row_seq_start AND r.retired_by IS NULL " +
  "WHERE s.scope_id = ? AND s.start_seq >= ? AND s.start_seq <= ? " +
  "ORDER BY s.start_seq";

function* interveningSourceRanges(
  sql: ReadSql,
  scopeId: number,
  startSeq: number,
  endSeq: number,
): Iterable<TimelineSourceRangeRow> {
  const records = sql.iterate<{ start_seq: number; end_seq: number; row: string | null }>(
    INTERVENING_SOURCE_RANGES_SQL,
    scopeId,
    startSeq,
    endSeq,
  );
  for (const record of records) {
    yield {
      startSeq: record.start_seq,
      endSeq: record.end_seq,
      row: record.row === null ? undefined : parseRow({ row: record.row }),
    };
  }
}

/**
 * Finds a reply interrupted by notices, plugins, or folded updates to earlier subagents,
 * mirroring `assistantContinuationIndex` in `TimelineProjection`.
 */
function findContinuingAssistantRow(
  sql: ReadSql,
  scopeId: number,
  entry: ProjectedTimelineRow,
): ProjectedTimelineRow | undefined {
  const candidate = sql.get<{ seq_start: number; item_type: string; row: string }>(
    "SELECT seq_start, item_type, row " +
      `FROM timeline_rows WHERE ${ACTIVE} AND item_type NOT IN ('notification', 'plugin') ` +
      "ORDER BY seq_start DESC LIMIT 1",
    scopeId,
  );
  if (!candidate || candidate.item_type !== "assistant_message") return undefined;
  const previous = parseRow(candidate);
  const canContinue = continuesInterruptedReply(previous, entry, (startSeq, endSeq) =>
    interveningSourceRanges(sql, scopeId, startSeq, endSeq),
  );
  return canContinue ? previous : undefined;
}

function findIdentityRow(sql: ReadSql, scopeId: number, identity: string): RowRecord | undefined {
  return sql.get<RowRecord>(
    "SELECT seq_start, item_type, row FROM timeline_rows " +
      "WHERE scope_id = ? AND identity = ? AND identity_live = 1",
    scopeId,
    identity,
  );
}

export const FIND_SUBMITTED_PROMPT_RECORD_SQL =
  "SELECT seq_start, item_type, row FROM timeline_rows INDEXED BY timeline_rows_client_message " +
  "WHERE scope_id = ? AND client_message_id = ? AND retired_by IS NULL " +
  "ORDER BY seq_start LIMIT 1";

function findSubmittedPromptRecord(
  sql: ReadSql,
  scopeId: number,
  clientMessageId: string,
): RowRecord | undefined {
  return sql.get<RowRecord>(FIND_SUBMITTED_PROMPT_RECORD_SQL, scopeId, clientMessageId);
}

type DeliveryRecord = Pick<RowRecord, "seq_start" | "row">;

// Delivery recovery reads across provider switches, which end live identities, so it looks rows up
// by type. Prompts and tool calls keep their text in `row`.
const DELIVERY_ROWS =
  "SELECT seq_start, row FROM timeline_rows INDEXED BY timeline_rows_type " +
  "WHERE scope_id = ? AND retired_by IS NULL ";

export const FIND_DELIVERED_PROMPTS_SQL =
  DELIVERY_ROWS +
  "AND item_type = 'user_message' " +
  "AND (client_message_id IN (SELECT value FROM json_each(?)) " +
  "OR json_extract(row, '$.item.messageId') IN (SELECT value FROM json_each(?)))";

// A tool call's identity is its call id, so matching it leaves unmatched payloads unread.
export const FIND_DELIVERED_TOOL_CALLS_SQL =
  DELIVERY_ROWS + "AND item_type = 'tool_call' AND identity IN (SELECT value FROM json_each(?))";

export const FIND_LAST_PROMPT_SQL =
  DELIVERY_ROWS + "AND item_type = 'user_message' ORDER BY seq_start DESC LIMIT 1";

function hasActiveTurn(
  sql: ReadSql,
  scopeId: number,
  turnId: string,
  activeSegmentStartSeq: number,
): boolean {
  return (
    sql.get(
      `SELECT 1 FROM timeline_rows WHERE ${ACTIVE} AND seq_start > ? AND turn_id = ? LIMIT 1`,
      scopeId,
      activeSegmentStartSeq,
      turnId,
    ) !== undefined
  );
}

function hasRetiredKey(sql: ReadSql, scopeId: number, kind: string, key: string): boolean {
  return (
    sql.get(
      "SELECT 1 FROM timeline_retired_keys WHERE scope_id = ? AND kind = ? AND key = ?",
      scopeId,
      kind,
      key,
    ) !== undefined
  );
}

function addRetiredKey(sql: WriteSql, scopeId: number, kind: string, key: string): void {
  sql.run(
    "INSERT OR IGNORE INTO timeline_retired_keys (scope_id, kind, key) VALUES (?, ?, ?)",
    scopeId,
    kind,
    key,
  );
}

function turnFooterSeq(
  sql: ReadSql,
  scopeId: number,
  turnId: string | undefined,
  activeSegmentStartSeq: number,
): number | null {
  const tail = sql.get<RowShape>(
    `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} ORDER BY seq_start DESC LIMIT 1`,
    scopeId,
  );
  if (!tail) return null;
  let last: RowShape | undefined = tail;
  if (turnId !== undefined) {
    last =
      sql.get<RowShape>(
        `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} AND seq_start > ? AND turn_id = ? ` +
          "ORDER BY seq_start DESC LIMIT 1",
        scopeId,
        activeSegmentStartSeq,
        turnId,
      ) ?? (tail.seq_start > activeSegmentStartSeq && tail.turn_id === null ? tail : undefined);
  }
  if (!last) return null;
  // A plugin append has no turn ID. Follow the same run to its actual end.
  if (last.seq_start < tail.seq_start) {
    const origin = last.turn_id ?? undefined;
    for (const row of sql.iterate<RowShape>(
      `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} AND seq_start > ? ORDER BY seq_start`,
      scopeId,
      last.seq_start,
    )) {
      if (!continuesMetricTurn(origin, row.turn_id ?? undefined, row.turn_trigger === 1)) break;
      last = row;
    }
  }
  return findTimelineTurnFooter(rowsEndingAt(sql, scopeId, last.seq_start));
}

function* rowsEndingAt(sql: ReadSql, scopeId: number, last: number) {
  for (const row of sql.iterate<RowShape>(
    `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} AND seq_start <= ? ` +
      "ORDER BY seq_start DESC",
    scopeId,
    last,
  )) {
    yield {
      position: row.seq_start,
      type: row.item_type,
      turnId: row.turn_id ?? undefined,
      isTrigger: row.turn_trigger === 1,
    };
  }
}

interface PageShapeRecord {
  seq_start: number;
  turn_id: string | null;
  turn_trigger: number;
  bytes: number;
}

// `octet_length` reads UTF-8 byte lengths from SQLite's record headers without hydrating row JSON
// or `timeline_text` payloads into JavaScript. Streamed text rows store `text: ""` in `row` and
// each chunk as a JSON string in `timeline_text`, so subtracting the 2 quote bytes per chunk yields
// the serialized JSON UTF-8 byte length of the full projected row.
const ROW_BYTES_EXPR =
  "octet_length(r.row) + CASE WHEN r.item_type IN ('assistant_message', 'reasoning') " +
  "THEN COALESCE((SELECT SUM(octet_length(t.text_json) - 2) FROM timeline_text t " +
  "WHERE t.scope_id = r.scope_id AND t.seq_start = r.seq_start), 0) ELSE 0 END";
const PAGE_SHAPE_COLUMNS = `r.seq_start, r.turn_id, r.turn_trigger, ${ROW_BYTES_EXPR} AS bytes`;

function toPageRowShape(record: PageShapeRecord): TimelinePageRowShape {
  return {
    seqStart: record.seq_start,
    turnId: record.turn_id ?? undefined,
    turnTrigger: record.turn_trigger === 1,
    bytes: record.bytes,
  };
}

/**
 * Lightweight index-walk adapter over the SQLite timeline tables for the shared page selector.
 * Scans only shape columns (`seq_start`, `turn_id`, `turn_trigger`), record byte lengths, and
 * source ranges during selection, hydrating full row payloads and streamed text chunks only for
 * selected rows.
 */
function createSqlitePageSource(sql: ReadSql, record: ScopeRecord): TimelinePageSource {
  const scopeId = record.id;
  return {
    hasActiveRows: record.active_count > 0,
    hasSourceRanges: () => lastSourceRange(sql, scopeId) !== undefined,
    *shapesAtOrBefore(atOrBefore: number) {
      for (const row of sql.iterate<PageShapeRecord>(
        `SELECT ${PAGE_SHAPE_COLUMNS} FROM timeline_rows r WHERE r.scope_id = ? AND r.retired_by IS NULL ` +
          "AND r.seq_start <= ? ORDER BY r.seq_start DESC",
        scopeId,
        atOrBefore,
      )) {
        yield toPageRowShape(row);
      }
    },
    *shapesAfter(afterSeq: number) {
      for (const row of sql.iterate<PageShapeRecord>(
        `SELECT ${PAGE_SHAPE_COLUMNS} FROM timeline_rows r WHERE r.scope_id = ? AND r.retired_by IS NULL ` +
          "AND r.seq_start > ? ORDER BY r.seq_start",
        scopeId,
        afterSeq,
      )) {
        yield toPageRowShape(row);
      }
    },
    *sourceRangesFrom(startSeq: number) {
      // Ranges are disjoint and ordered: start from the one that may contain `startSeq`.
      const first =
        sql.get<{ start_seq: number }>(
          "SELECT start_seq FROM timeline_source_ranges WHERE scope_id = ? AND start_seq <= ? " +
            "ORDER BY start_seq DESC LIMIT 1",
          scopeId,
          startSeq,
        )?.start_seq ?? Number.MIN_SAFE_INTEGER;
      for (const range of sql.iterate<SourceRangeRecord>(
        "SELECT start_seq, end_seq, row_seq_start FROM timeline_source_ranges " +
          "WHERE scope_id = ? AND start_seq >= ? ORDER BY start_seq",
        scopeId,
        first,
      )) {
        if (range.end_seq < startSeq) continue;
        yield {
          startSeq: range.start_seq,
          endSeq: range.end_seq,
          rowSeqStart: range.row_seq_start,
        };
      }
    },
    rowBytesAt: (seqStart: number) =>
      sql.get<{ bytes: number }>(
        `SELECT ${ROW_BYTES_EXPR} AS bytes FROM timeline_rows r WHERE r.scope_id = ? AND r.seq_start = ?`,
        scopeId,
        seqStart,
      )!.bytes,
    spanStartAtOrBefore: (seqStart: number) =>
      sql.get<{ seq_start: number }>(
        `SELECT seq_start FROM timeline_rows WHERE ${ACTIVE} AND span_start = 1 ` +
          "AND seq_start <= ? ORDER BY seq_start DESC LIMIT 1",
        scopeId,
        seqStart,
      )!.seq_start,
    hasActiveAnchorIn: (startSeq: number, endSeq: number) =>
      sql.get(
        `SELECT 1 FROM timeline_rows WHERE ${ACTIVE} AND seq_start >= ? AND seq_start < ? LIMIT 1`,
        scopeId,
        startSeq,
        endSeq,
      ) !== undefined,
    retirementAt: (seq: number) => {
      const retirement = sql.get<RetirementRecord>(
        "SELECT seq, retire_from_seq FROM timeline_retirements WHERE scope_id = ? AND seq = ?",
        scopeId,
        seq,
      );
      return retirement
        ? { seq: retirement.seq, retireFromSeq: retirement.retire_from_seq }
        : undefined;
    },
    retirementsInRange: (startSeq: number, endSeq: number) =>
      sql
        .all<RetirementRecord>(
          "SELECT seq, retire_from_seq FROM timeline_retirements " +
            "WHERE scope_id = ? AND seq >= ? AND seq <= ? ORDER BY seq",
          scopeId,
          startSeq,
          endSeq,
        )
        .map((retirement) => ({
          seq: retirement.seq,
          retireFromSeq: retirement.retire_from_seq,
        })),
    readActiveRows: (range) => readActiveRows(sql, scopeId, range),
    readRowAt: (seqStart) => readRow(sql, scopeId, seqStart),
  };
}
