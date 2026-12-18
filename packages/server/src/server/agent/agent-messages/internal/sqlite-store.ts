import type {
  AgentAttachment,
  AgentMessageDeliveryClass,
  AgentMessageOriginTransport,
  QueuedProviderSwitch,
} from "@getpaseo/protocol/messages";
import type { DaemonDatabase, SchemaModule, WriteSql } from "../../../database/index.js";
import type { AgentPromptSource } from "../envelope.js";
import {
  MAX_AGENT_QUEUE_DEPTH,
  type AgentMessageQueueStore,
  type EnqueueStoreInput,
  type EnqueueStoreResult,
  type PersistedQueuedMessage,
  type PromoteStoreResult,
  type QueuedMessageState,
  type QueuedMessageUrgency,
  type WithdrawStoreResult,
} from "../store.js";
import { assertValidRecipientId, cloneQueuedMessage, sortQueuedMessages } from "./queue-state.js";

/**
 * Tables of the agent message queue store.
 *
 * `agent_message_queue_recipients` holds the monotonic `next_seq` counter per recipient so
 * sequence numbers never regress across withdrawals, removals, clears, or daemon restarts.
 *
 * `agent_message_queue_items` holds undelivered messages. Caller-supplied strings (`id_json`,
 * `text_json`, `session_mode_json`, `fingerprint_json`) and structured payloads
 * (`attachments_json`, `source_json`, `provider_switch_json`) are stored as JSON strings because
 * `node:sqlite` truncates raw `TEXT` values at the first NUL byte and replaces lone surrogates
 * with U+FFFD during UTF-8 conversion.
 */
const SCHEMA_V1 = `
CREATE TABLE agent_message_queue_recipients (
  recipient_id TEXT PRIMARY KEY,
  next_seq INTEGER NOT NULL CHECK (next_seq >= 1)
);

CREATE TABLE agent_message_queue_items (
  recipient_id TEXT NOT NULL REFERENCES agent_message_queue_recipients (recipient_id) ON DELETE CASCADE,
  id_json TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  enqueued_at TEXT NOT NULL,
  text_json TEXT NOT NULL,
  attachments_json TEXT NOT NULL,
  source_json TEXT,
  session_mode_json TEXT,
  provider_switch_json TEXT,
  unarchive INTEGER NOT NULL CHECK (unarchive IN (0, 1)),
  clear_pending_permissions INTEGER NOT NULL CHECK (clear_pending_permissions IN (0, 1)),
  urgency TEXT CHECK (urgency IS NULL OR urgency IN ('steer', 'interrupt')),
  held INTEGER NOT NULL CHECK (held IN (0, 1)),
  state TEXT NOT NULL CHECK (state IN ('queued', 'dispatching')),
  dispatch_attempted_at TEXT,
  fingerprint_json TEXT,
  PRIMARY KEY (recipient_id, id_json),
  UNIQUE (recipient_id, seq)
);
`;

const SCHEMA_V2 = `
ALTER TABLE agent_message_queue_items
  ADD COLUMN delivery_class INTEGER CHECK (delivery_class IS NULL OR delivery_class IN (0, 1, 2, 3));
ALTER TABLE agent_message_queue_items
  ADD COLUMN max_queue_wait_ms INTEGER CHECK (max_queue_wait_ms IS NULL OR max_queue_wait_ms >= -1);
ALTER TABLE agent_message_queue_items
  ADD COLUMN origin_transport TEXT CHECK (
    origin_transport IS NULL OR origin_transport IN ('local', 'cloud', 'nats', 'holepunch', 'github')
  );
`;

/** The agent message queue store's schema in the daemon database. */
export const agentMessageQueueSchema: SchemaModule = {
  name: "agent_message_queues",
  migrations: [{ up: (sql) => sql.exec(SCHEMA_V1) }, { up: (sql) => sql.exec(SCHEMA_V2) }],
};

interface QueueItemRow {
  recipient_id: string;
  id_json: string;
  seq: number;
  enqueued_at: string;
  text_json: string;
  attachments_json: string;
  source_json: string | null;
  session_mode_json: string | null;
  provider_switch_json: string | null;
  delivery_class: AgentMessageDeliveryClass | null;
  max_queue_wait_ms: number | null;
  origin_transport: AgentMessageOriginTransport | null;
  unarchive: number;
  clear_pending_permissions: number;
  urgency: QueuedMessageUrgency | null;
  held: number;
  state: QueuedMessageState;
  dispatch_attempted_at: string | null;
  fingerprint_json: string | null;
}

const ITEM_COLUMNS =
  "recipient_id, id_json, seq, enqueued_at, text_json, attachments_json, source_json, " +
  "session_mode_json, provider_switch_json, delivery_class, max_queue_wait_ms, origin_transport, " +
  "unarchive, clear_pending_permissions, urgency, held, " +
  "state, dispatch_attempted_at, fingerprint_json";

function encodeText(value: string): string {
  return JSON.stringify(value);
}

function decodeText(value: string): string {
  return JSON.parse(value) as string;
}

function deserializeRow(row: QueueItemRow): PersistedQueuedMessage {
  const record: PersistedQueuedMessage = {
    id: decodeText(row.id_json),
    recipientId: row.recipient_id,
    seq: row.seq,
    enqueuedAt: row.enqueued_at,
    text: decodeText(row.text_json),
    attachments: JSON.parse(row.attachments_json) as AgentAttachment[],
    source: row.source_json === null ? null : (JSON.parse(row.source_json) as AgentPromptSource),
    unarchive: row.unarchive === 1,
    clearPendingPermissions: row.clear_pending_permissions === 1,
    urgency: row.urgency,
    held: row.held === 1,
    state: row.state,
  };
  if (row.session_mode_json !== null) {
    record.sessionMode = decodeText(row.session_mode_json);
  }
  if (row.provider_switch_json !== null) {
    record.providerSwitch = JSON.parse(row.provider_switch_json) as QueuedProviderSwitch;
  }
  if (row.delivery_class !== null) {
    record.deliveryClass = row.delivery_class;
  }
  if (row.max_queue_wait_ms !== null) {
    record.maxQueueWaitMs = row.max_queue_wait_ms < 0 ? null : row.max_queue_wait_ms;
  }
  if (row.origin_transport !== null) {
    record.originTransport = row.origin_transport;
  }
  if (row.dispatch_attempted_at !== null) {
    record.dispatchAttemptedAt = row.dispatch_attempted_at;
  }
  if (row.fingerprint_json !== null) {
    record.fingerprint = decodeText(row.fingerprint_json);
  }
  return record;
}

function allocateSequence(input: {
  sql: WriteSql;
  recipientId: string;
  insertBeforeId: string | undefined;
}): { seq: number; nextSeq: number } {
  const { sql, recipientId, insertBeforeId } = input;
  const recipientRow = sql.get<{ next_seq: number }>(
    "SELECT next_seq FROM agent_message_queue_recipients WHERE recipient_id = ?",
    recipientId,
  );
  const currentNextSeq = recipientRow?.next_seq ?? 1;
  const targetRow = insertBeforeId
    ? sql.get<{ seq: number }>(
        "SELECT seq FROM agent_message_queue_items WHERE recipient_id = ? AND id_json = ?",
        recipientId,
        encodeText(insertBeforeId),
      )
    : undefined;

  if (!targetRow) {
    return { seq: currentNextSeq, nextSeq: currentNextSeq + 1 };
  }

  const tailRows = sql.all<{ id_json: string; seq: number }>(
    "SELECT id_json, seq FROM agent_message_queue_items " +
      "WHERE recipient_id = ? AND seq >= ? ORDER BY seq ASC",
    recipientId,
    targetRow.seq,
  );
  let previousSeq = targetRow.seq;
  const shifts: Array<{ idJson: string; nextSeq: number }> = [];
  for (const item of tailRows) {
    const shiftedSeq = Math.max(item.seq, previousSeq + 1);
    if (shiftedSeq !== item.seq) {
      shifts.push({ idJson: item.id_json, nextSeq: shiftedSeq });
    }
    previousSeq = shiftedSeq;
  }
  // Shift in descending seq order so UNIQUE (recipient_id, seq) holds at every step.
  for (let index = shifts.length - 1; index >= 0; index -= 1) {
    const shift = shifts[index]!;
    sql.run(
      "UPDATE agent_message_queue_items SET seq = ? WHERE recipient_id = ? AND id_json = ?",
      shift.nextSeq,
      recipientId,
      shift.idJson,
    );
  }
  return {
    seq: targetRow.seq,
    nextSeq: Math.max(currentNextSeq + 1, previousSeq + 1),
  };
}

function buildInsertedRecord(input: {
  message: EnqueueStoreInput;
  seq: number;
}): PersistedQueuedMessage {
  const { message, seq } = input;
  const record: PersistedQueuedMessage = {
    id: message.id,
    recipientId: message.recipientId,
    seq,
    enqueuedAt: message.enqueuedAt,
    text: message.text,
    attachments: structuredClone(message.attachments),
    source: message.source ? structuredClone(message.source) : null,
    unarchive: message.unarchive,
    clearPendingPermissions: message.clearPendingPermissions,
    urgency: message.urgency,
    held: message.held,
    state: "queued",
  };
  if (message.sessionMode !== undefined) {
    record.sessionMode = message.sessionMode;
  }
  if (message.providerSwitch !== undefined) {
    record.providerSwitch = structuredClone(message.providerSwitch);
  }
  if (message.deliveryClass !== undefined) {
    record.deliveryClass = message.deliveryClass;
  }
  if (message.maxQueueWaitMs !== undefined) {
    record.maxQueueWaitMs = message.maxQueueWaitMs;
  }
  if (message.originTransport !== undefined) {
    record.originTransport = message.originTransport;
  }
  if (message.fingerprint !== undefined) {
    record.fingerprint = message.fingerprint;
  }
  return record;
}

function insertQueueRow(input: { sql: WriteSql; record: PersistedQueuedMessage }): void {
  const { sql, record } = input;
  sql.run(
    `INSERT INTO agent_message_queue_items (${ITEM_COLUMNS}) ` +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    record.recipientId,
    encodeText(record.id),
    record.seq,
    record.enqueuedAt,
    encodeText(record.text),
    JSON.stringify(record.attachments),
    record.source === null ? null : JSON.stringify(record.source),
    record.sessionMode === undefined ? null : encodeText(record.sessionMode),
    record.providerSwitch === undefined ? null : JSON.stringify(record.providerSwitch),
    record.deliveryClass ?? null,
    record.maxQueueWaitMs === undefined ? null : (record.maxQueueWaitMs ?? -1),
    record.originTransport ?? null,
    record.unarchive ? 1 : 0,
    record.clearPendingPermissions ? 1 : 0,
    record.urgency,
    record.held ? 1 : 0,
    record.state,
    null,
    record.fingerprint === undefined ? null : encodeText(record.fingerprint),
  );
}

function enqueueInTransaction(input: {
  sql: WriteSql;
  message: EnqueueStoreInput;
}): EnqueueStoreResult {
  const { sql, message } = input;
  const existingRow = sql.get<QueueItemRow>(
    `SELECT ${ITEM_COLUMNS} FROM agent_message_queue_items WHERE recipient_id = ? AND id_json = ?`,
    message.recipientId,
    encodeText(message.id),
  );
  if (existingRow) {
    const existing = deserializeRow(existingRow);
    if (existing.fingerprint !== message.fingerprint) {
      return { status: "conflict" };
    }
    return { status: "duplicate", record: existing };
  }

  const countRow = sql.get<{ count: number }>(
    "SELECT COUNT(*) AS count FROM agent_message_queue_items WHERE recipient_id = ?",
    message.recipientId,
  );
  if ((countRow?.count ?? 0) >= MAX_AGENT_QUEUE_DEPTH) {
    return { status: "full", limit: MAX_AGENT_QUEUE_DEPTH };
  }

  const { seq, nextSeq } = allocateSequence({
    sql,
    recipientId: message.recipientId,
    insertBeforeId: message.insertBeforeId,
  });

  sql.run(
    "INSERT INTO agent_message_queue_recipients (recipient_id, next_seq) VALUES (?, ?) " +
      "ON CONFLICT (recipient_id) DO UPDATE SET next_seq = excluded.next_seq",
    message.recipientId,
    nextSeq,
  );

  const record = buildInsertedRecord({ message, seq });
  insertQueueRow({ sql, record });
  return { status: "inserted", record };
}

/**
 * Durable SQLite `AgentMessageQueueStore` backed by the daemon database.
 * Open the database with `agentMessageQueueSchema`.
 */
export function createSqliteAgentMessageQueueStore(
  database: DaemonDatabase,
): AgentMessageQueueStore {
  return {
    async listAll(): Promise<PersistedQueuedMessage[]> {
      return database.read((sql) =>
        sql
          .all<QueueItemRow>(
            `SELECT ${ITEM_COLUMNS} FROM agent_message_queue_items ORDER BY recipient_id ASC, seq ASC`,
          )
          .map(deserializeRow),
      );
    },

    async listByRecipient(recipientId: string): Promise<PersistedQueuedMessage[]> {
      assertValidRecipientId(recipientId);
      return database.read((sql) =>
        sql
          .all<QueueItemRow>(
            `SELECT ${ITEM_COLUMNS} FROM agent_message_queue_items WHERE recipient_id = ? ORDER BY seq ASC`,
            recipientId,
          )
          .map(deserializeRow),
      );
    },

    async enqueue(input: EnqueueStoreInput): Promise<EnqueueStoreResult> {
      assertValidRecipientId(input.recipientId);
      if (!input.id) {
        throw new Error("Queued message id must be non-empty");
      }
      if (!input.enqueuedAt) {
        throw new Error("Queued message enqueuedAt must be non-empty");
      }
      return database.write((sql) => enqueueInTransaction({ sql, message: input }));
    },

    async markDispatching(
      recipientId: string,
      ids: readonly string[],
      attemptedAt: string,
    ): Promise<PersistedQueuedMessage[]> {
      assertValidRecipientId(recipientId);
      if (ids.length === 0) {
        return [];
      }
      return database.write((sql) => {
        const hasItems = sql.get<{ present: number }>(
          "SELECT 1 AS present FROM agent_message_queue_items WHERE recipient_id = ? LIMIT 1",
          recipientId,
        );
        if (!hasItems) {
          return [];
        }
        if (!attemptedAt) {
          throw new Error("attemptedAt must be non-empty");
        }
        const transitioned: PersistedQueuedMessage[] = [];
        for (const id of new Set(ids)) {
          const updated = sql.get<QueueItemRow>(
            "UPDATE agent_message_queue_items " +
              "SET state = 'dispatching', dispatch_attempted_at = ? " +
              "WHERE recipient_id = ? AND id_json = ? AND state = 'queued' " +
              `RETURNING ${ITEM_COLUMNS}`,
            attemptedAt,
            recipientId,
            encodeText(id),
          );
          if (updated) {
            transitioned.push(deserializeRow(updated));
          }
        }
        return sortQueuedMessages(transitioned);
      });
    },

    async revertDispatching(recipientId: string, ids: readonly string[]): Promise<void> {
      assertValidRecipientId(recipientId);
      if (ids.length === 0) {
        return;
      }
      database.write((sql) => {
        for (const id of new Set(ids)) {
          sql.run(
            "UPDATE agent_message_queue_items " +
              "SET state = 'queued', dispatch_attempted_at = NULL " +
              "WHERE recipient_id = ? AND id_json = ? AND state = 'dispatching'",
            recipientId,
            encodeText(id),
          );
        }
      });
    },

    async markHeld(recipientId: string): Promise<PersistedQueuedMessage[]> {
      assertValidRecipientId(recipientId);
      return database.write((sql) => {
        sql.run(
          "UPDATE agent_message_queue_items " +
            "SET held = 1, urgency = NULL " +
            "WHERE recipient_id = ? AND (held = 0 OR urgency IS NOT NULL)",
          recipientId,
        );
        return sql
          .all<QueueItemRow>(
            `SELECT ${ITEM_COLUMNS} FROM agent_message_queue_items WHERE recipient_id = ? ORDER BY seq ASC`,
            recipientId,
          )
          .map(deserializeRow);
      });
    },

    async clearHeld(recipientId: string): Promise<void> {
      assertValidRecipientId(recipientId);
      database.write((sql) => {
        sql.run(
          "UPDATE agent_message_queue_items SET held = 0 WHERE recipient_id = ? AND held = 1",
          recipientId,
        );
      });
    },

    async clearUrgency(recipientId: string, ids: readonly string[]): Promise<void> {
      assertValidRecipientId(recipientId);
      if (ids.length === 0) {
        return;
      }
      database.write((sql) => {
        for (const id of new Set(ids)) {
          sql.run(
            "UPDATE agent_message_queue_items " +
              "SET urgency = NULL " +
              "WHERE recipient_id = ? AND id_json = ? AND urgency IS NOT NULL",
            recipientId,
            encodeText(id),
          );
        }
      });
    },

    async promote(
      recipientId: string,
      targetId: string,
      urgency: QueuedMessageUrgency,
    ): Promise<PromoteStoreResult> {
      assertValidRecipientId(recipientId);
      return database.write((sql) => {
        const target = sql.get<{ seq: number; state: QueuedMessageState }>(
          "SELECT seq, state FROM agent_message_queue_items WHERE recipient_id = ? AND id_json = ?",
          recipientId,
          encodeText(targetId),
        );
        if (!target) {
          return { status: "not_found" };
        }
        if (target.state === "dispatching") {
          return { status: "already_dispatching" };
        }
        // Prefix 0..target advances in FIFO admission order; items already
        // dispatching stay in flight untouched while queued items are released.
        sql.run(
          "UPDATE agent_message_queue_items " +
            "SET held = 0, urgency = ? " +
            "WHERE recipient_id = ? AND seq <= ? AND state = 'queued'",
          urgency,
          recipientId,
          target.seq,
        );
        const items = sql
          .all<QueueItemRow>(
            `SELECT ${ITEM_COLUMNS} FROM agent_message_queue_items WHERE recipient_id = ? ORDER BY seq ASC`,
            recipientId,
          )
          .map(deserializeRow);
        const promoted = items
          .filter((item) => item.seq <= target.seq && item.state === "queued")
          .map(cloneQueuedMessage);
        return { status: "promoted", promoted, items };
      });
    },

    async withdraw(recipientId: string, id: string): Promise<WithdrawStoreResult> {
      assertValidRecipientId(recipientId);
      return database.write((sql) => {
        const candidate = sql.get<QueueItemRow>(
          `SELECT ${ITEM_COLUMNS} FROM agent_message_queue_items WHERE recipient_id = ? AND id_json = ?`,
          recipientId,
          encodeText(id),
        );
        if (!candidate) {
          return { status: "not_found" };
        }
        if (candidate.state === "dispatching") {
          return { status: "already_dispatching" };
        }
        sql.run(
          "DELETE FROM agent_message_queue_items WHERE recipient_id = ? AND id_json = ?",
          recipientId,
          encodeText(id),
        );
        return { status: "withdrawn", item: deserializeRow(candidate) };
      });
    },

    async remove(recipientId: string, ids: readonly string[]): Promise<void> {
      assertValidRecipientId(recipientId);
      if (ids.length === 0) {
        return;
      }
      database.write((sql) => {
        for (const id of new Set(ids)) {
          sql.run(
            "DELETE FROM agent_message_queue_items WHERE recipient_id = ? AND id_json = ?",
            recipientId,
            encodeText(id),
          );
        }
      });
    },

    async clearRecipient(recipientId: string): Promise<PersistedQueuedMessage[]> {
      assertValidRecipientId(recipientId);
      return database.write((sql) => {
        const rows = sql.all<QueueItemRow>(
          `SELECT ${ITEM_COLUMNS} FROM agent_message_queue_items WHERE recipient_id = ? ORDER BY seq ASC`,
          recipientId,
        );
        if (rows.length === 0) {
          return [];
        }
        sql.run("DELETE FROM agent_message_queue_items WHERE recipient_id = ?", recipientId);
        return rows.map(deserializeRow);
      });
    },
  };
}
