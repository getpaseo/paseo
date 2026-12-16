import { randomUUID } from "node:crypto";
import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "pino";
import { z } from "zod";
import type { DaemonDatabase, SchemaModule } from "../../../database/index.js";
import {
  RECIPIENT_CLOSURE_REASONS,
  type RecipientClosureReason,
} from "../../agent-messages/index.js";
import type {
  AgentSubscription,
  AgentSubscriptionReceipt,
  AgentSubscriptionReceiptFilter,
  AgentSubscriptionStore,
  AgentSubscriptionUpsertInput,
  RecordAgentSubscriptionReceiptInput,
} from "../store.js";

const RECEIPT_RETENTION_MS = 30 * 24 * 60 * 60_000;

const SCHEMA_V1 = `
CREATE TABLE agent_subscriptions (
  id TEXT PRIMARY KEY,
  subscriber_agent_id TEXT NOT NULL,
  target_agent_id TEXT NOT NULL,
  target_server_id TEXT,
  bound_to_parent INTEGER NOT NULL CHECK (bound_to_parent IN (0, 1)),
  last_notified_turn_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX agent_subscriptions_edge_idx
  ON agent_subscriptions (subscriber_agent_id, target_agent_id, COALESCE(target_server_id, ''));

CREATE INDEX agent_subscriptions_target_idx
  ON agent_subscriptions (target_agent_id, COALESCE(target_server_id, ''));

CREATE INDEX agent_subscriptions_subscriber_idx
  ON agent_subscriptions (subscriber_agent_id);
`;

const SCHEMA_V2 = `
CREATE TABLE agent_subscription_receipts (
  id TEXT PRIMARY KEY,
  subscriber_agent_id TEXT NOT NULL,
  target_agent_id TEXT NOT NULL,
  target_server_id TEXT,
  turn_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  message_id TEXT NOT NULL,
  delivered_at TEXT NOT NULL,
  subscriber_internal INTEGER NOT NULL DEFAULT 0 CHECK (subscriber_internal IN (0, 1)),
  target_internal INTEGER NOT NULL DEFAULT 0 CHECK (target_internal IN (0, 1))
);

CREATE UNIQUE INDEX agent_subscription_receipts_delivery_idx
  ON agent_subscription_receipts (
    subscriber_agent_id, target_agent_id, COALESCE(target_server_id, ''), turn_id, reason
  );

CREATE INDEX agent_subscription_receipts_target_idx
  ON agent_subscription_receipts (
    target_agent_id, COALESCE(target_server_id, ''), turn_id
  );

CREATE INDEX agent_subscription_receipts_delivered_idx
  ON agent_subscription_receipts (delivered_at);
`;

/** The durable agent subscriptions schema in the daemon database. */
export const agentSubscriptionsSchema: SchemaModule = {
  name: "agent_subscriptions",
  migrations: [{ up: (sql) => sql.exec(SCHEMA_V1) }, { up: (sql) => sql.exec(SCHEMA_V2) }],
};

interface SubscriptionRow {
  id: string;
  subscriber_agent_id: string;
  target_agent_id: string;
  target_server_id: string | null;
  bound_to_parent: number;
  last_notified_turn_id: string | null;
  created_at: string;
  updated_at: string;
}

const COLUMNS =
  "id, subscriber_agent_id, target_agent_id, target_server_id, bound_to_parent, " +
  "last_notified_turn_id, created_at, updated_at";

interface ReceiptRow {
  id: string;
  subscriber_agent_id: string;
  target_agent_id: string;
  target_server_id: string | null;
  turn_id: string;
  reason: string;
  message_id: string;
  delivered_at: string;
  subscriber_internal: number;
  target_internal: number;
}

const RECEIPT_COLUMNS =
  "id, subscriber_agent_id, target_agent_id, target_server_id, turn_id, reason, message_id, delivered_at, " +
  "subscriber_internal, target_internal";

function deserializeReceiptRow(row: ReceiptRow): AgentSubscriptionReceipt {
  return {
    id: row.id,
    subscriberAgentId: row.subscriber_agent_id,
    targetAgentId: row.target_agent_id,
    targetServerId: row.target_server_id,
    turnId: row.turn_id,
    reason: row.reason as AgentSubscriptionReceipt["reason"],
    messageId: row.message_id,
    deliveredAt: row.delivered_at,
    subscriberInternal: row.subscriber_internal === 1,
    targetInternal: row.target_internal === 1,
  };
}

function deserializeRow(row: SubscriptionRow): AgentSubscription {
  return {
    id: row.id,
    subscriberAgentId: row.subscriber_agent_id,
    targetAgentId: row.target_agent_id,
    targetServerId: row.target_server_id,
    boundToParent: row.bound_to_parent === 1,
    lastNotifiedTurnId: row.last_notified_turn_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeServerKey(serverId: string | null): string {
  return serverId ?? "";
}

/**
 * Durable SQLite `AgentSubscriptionStore` backed by the daemon database.
 * Open the database with `agentSubscriptionsSchema`.
 */
export function createSqliteAgentSubscriptionStore(
  database: DaemonDatabase,
): AgentSubscriptionStore {
  return {
    async list(): Promise<AgentSubscription[]> {
      return database.read((sql) =>
        sql
          .all<SubscriptionRow>(
            `SELECT ${COLUMNS} FROM agent_subscriptions ORDER BY created_at ASC, id ASC`,
          )
          .map(deserializeRow),
      );
    },

    async listBySubscriber(subscriberAgentId: string): Promise<AgentSubscription[]> {
      return database.read((sql) =>
        sql
          .all<SubscriptionRow>(
            `SELECT ${COLUMNS} FROM agent_subscriptions WHERE subscriber_agent_id = ? ORDER BY created_at ASC, id ASC`,
            subscriberAgentId,
          )
          .map(deserializeRow),
      );
    },

    async listByTarget(
      targetAgentId: string,
      targetServerId: string | null,
    ): Promise<AgentSubscription[]> {
      return database.read((sql) =>
        sql
          .all<SubscriptionRow>(
            `SELECT ${COLUMNS} FROM agent_subscriptions ` +
              "WHERE target_agent_id = ? AND COALESCE(target_server_id, '') = ? " +
              "ORDER BY created_at ASC, id ASC",
            targetAgentId,
            normalizeServerKey(targetServerId),
          )
          .map(deserializeRow),
      );
    },

    async get(
      subscriberAgentId: string,
      targetAgentId: string,
      targetServerId: string | null,
    ): Promise<AgentSubscription | null> {
      return database.read((sql) => {
        const row = sql.get<SubscriptionRow>(
          `SELECT ${COLUMNS} FROM agent_subscriptions ` +
            "WHERE subscriber_agent_id = ? AND target_agent_id = ? AND COALESCE(target_server_id, '') = ?",
          subscriberAgentId,
          targetAgentId,
          normalizeServerKey(targetServerId),
        );
        return row ? deserializeRow(row) : null;
      });
    },

    async upsert(input: AgentSubscriptionUpsertInput): Promise<AgentSubscription> {
      return database.write((sql) => {
        const now = new Date().toISOString();
        const serverKey = normalizeServerKey(input.targetServerId);
        const existing = sql.get<SubscriptionRow>(
          `SELECT ${COLUMNS} FROM agent_subscriptions ` +
            "WHERE subscriber_agent_id = ? AND target_agent_id = ? AND COALESCE(target_server_id, '') = ?",
          input.subscriberAgentId,
          input.targetAgentId,
          serverKey,
        );
        if (existing) {
          const nextLastNotifiedTurnId =
            input.lastNotifiedTurnId !== undefined
              ? input.lastNotifiedTurnId
              : existing.last_notified_turn_id;
          sql.run(
            "UPDATE agent_subscriptions " +
              "SET bound_to_parent = ?, last_notified_turn_id = ?, updated_at = ? " +
              "WHERE id = ?",
            input.boundToParent ? 1 : 0,
            nextLastNotifiedTurnId,
            now,
            existing.id,
          );
          return deserializeRow({
            ...existing,
            bound_to_parent: input.boundToParent ? 1 : 0,
            last_notified_turn_id: nextLastNotifiedTurnId,
            updated_at: now,
          });
        }

        const record: AgentSubscription = {
          id: randomUUID(),
          subscriberAgentId: input.subscriberAgentId,
          targetAgentId: input.targetAgentId,
          targetServerId: input.targetServerId,
          boundToParent: input.boundToParent,
          lastNotifiedTurnId: input.lastNotifiedTurnId ?? null,
          createdAt: now,
          updatedAt: now,
        };
        sql.run(
          `INSERT INTO agent_subscriptions (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          record.id,
          record.subscriberAgentId,
          record.targetAgentId,
          record.targetServerId,
          record.boundToParent ? 1 : 0,
          record.lastNotifiedTurnId,
          record.createdAt,
          record.updatedAt,
        );
        return record;
      });
    },

    async updateLastNotifiedTurnId(id: string, turnId: string | null): Promise<void> {
      database.write((sql) => {
        sql.run(
          "UPDATE agent_subscriptions SET last_notified_turn_id = ?, updated_at = ? WHERE id = ?",
          turnId,
          new Date().toISOString(),
          id,
        );
      });
    },

    async recordReceipt(
      input: RecordAgentSubscriptionReceiptInput,
    ): Promise<AgentSubscriptionReceipt> {
      return database.write((sql) => {
        const now = new Date().toISOString();
        sql.run(
          "UPDATE agent_subscriptions SET last_notified_turn_id = ?, updated_at = ? WHERE id = ?",
          input.turnId,
          now,
          input.subscriptionId,
        );
        const cutoff = new Date(Date.now() - RECEIPT_RETENTION_MS).toISOString();
        sql.run("DELETE FROM agent_subscription_receipts WHERE delivered_at < ?", cutoff);
        const serverKey = normalizeServerKey(input.targetServerId);
        const existing = sql.get<ReceiptRow>(
          `SELECT ${RECEIPT_COLUMNS} FROM agent_subscription_receipts ` +
            "WHERE subscriber_agent_id = ? AND target_agent_id = ? " +
            "AND COALESCE(target_server_id, '') = ? AND turn_id = ? AND reason = ?",
          input.subscriberAgentId,
          input.targetAgentId,
          serverKey,
          input.turnId,
          input.reason,
        );
        if (existing) {
          const subscriberInternal = input.subscriberInternal ?? false;
          const targetInternal = input.targetInternal ?? false;
          const deliveredAt = existing.message_id === input.messageId ? existing.delivered_at : now;
          sql.run(
            "UPDATE agent_subscription_receipts SET message_id = ?, delivered_at = ?, " +
              "subscriber_internal = ?, target_internal = ? WHERE id = ?",
            input.messageId,
            deliveredAt,
            subscriberInternal ? 1 : 0,
            targetInternal ? 1 : 0,
            existing.id,
          );
          return deserializeReceiptRow({
            ...existing,
            message_id: input.messageId,
            delivered_at: deliveredAt,
            subscriber_internal: subscriberInternal ? 1 : 0,
            target_internal: targetInternal ? 1 : 0,
          });
        }
        const receipt: AgentSubscriptionReceipt = {
          id: randomUUID(),
          subscriberAgentId: input.subscriberAgentId,
          targetAgentId: input.targetAgentId,
          targetServerId: input.targetServerId,
          turnId: input.turnId,
          reason: input.reason,
          messageId: input.messageId,
          deliveredAt: now,
          subscriberInternal: input.subscriberInternal ?? false,
          targetInternal: input.targetInternal ?? false,
        };
        sql.run(
          `INSERT INTO agent_subscription_receipts (${RECEIPT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          receipt.id,
          receipt.subscriberAgentId,
          receipt.targetAgentId,
          receipt.targetServerId,
          receipt.turnId,
          receipt.reason,
          receipt.messageId,
          receipt.deliveredAt,
          receipt.subscriberInternal ? 1 : 0,
          receipt.targetInternal ? 1 : 0,
        );
        return receipt;
      });
    },

    async listReceipts(
      filter: AgentSubscriptionReceiptFilter = {},
    ): Promise<AgentSubscriptionReceipt[]> {
      const cutoff = new Date(Date.now() - RECEIPT_RETENTION_MS).toISOString();
      const clauses: string[] = ["delivered_at >= ?"];
      const params: (string | number)[] = [cutoff];
      if (filter.excludeInternal) {
        clauses.push("subscriber_internal = 0 AND target_internal = 0");
      }
      if (filter.subscriberAgentId !== undefined) {
        clauses.push("subscriber_agent_id = ?");
        params.push(filter.subscriberAgentId);
      }
      if (filter.targetAgentId !== undefined) {
        clauses.push("target_agent_id = ?");
        params.push(filter.targetAgentId);
      }
      if (filter.targetServerId !== undefined) {
        clauses.push("COALESCE(target_server_id, '') = ?");
        params.push(normalizeServerKey(filter.targetServerId));
      }
      if (filter.turnId !== undefined) {
        clauses.push("turn_id = ?");
        params.push(filter.turnId);
      }
      const limit = Math.min(Math.max(filter.limit ?? 100, 1), 501);
      const offset = Math.max(filter.offset ?? 0, 0);
      const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
      return database.read((sql) =>
        sql
          .all<ReceiptRow>(
            `SELECT ${RECEIPT_COLUMNS} FROM agent_subscription_receipts${where} ` +
              "ORDER BY delivered_at DESC, rowid DESC LIMIT ? OFFSET ?",
            ...params,
            limit,
            offset,
          )
          .map(deserializeReceiptRow),
      );
    },

    async remove(id: string): Promise<boolean> {
      return database.write(
        (sql) => sql.run("DELETE FROM agent_subscriptions WHERE id = ?", id).changes > 0,
      );
    },

    async removeEdge(
      subscriberAgentId: string,
      targetAgentId: string,
      targetServerId: string | null,
    ): Promise<boolean> {
      return database.write(
        (sql) =>
          sql.run(
            "DELETE FROM agent_subscriptions " +
              "WHERE subscriber_agent_id = ? AND target_agent_id = ? AND COALESCE(target_server_id, '') = ?",
            subscriberAgentId,
            targetAgentId,
            normalizeServerKey(targetServerId),
          ).changes > 0,
      );
    },

    async removeParentBoundForTarget(
      targetAgentId: string,
      targetServerId: string | null,
    ): Promise<AgentSubscription[]> {
      return database.write((sql) => {
        const serverKey = normalizeServerKey(targetServerId);
        const rows = sql.all<SubscriptionRow>(
          `SELECT ${COLUMNS} FROM agent_subscriptions ` +
            "WHERE target_agent_id = ? AND COALESCE(target_server_id, '') = ? AND bound_to_parent = 1",
          targetAgentId,
          serverKey,
        );
        if (rows.length === 0) return [];
        sql.run(
          "DELETE FROM agent_subscriptions " +
            "WHERE target_agent_id = ? AND COALESCE(target_server_id, '') = ? AND bound_to_parent = 1",
          targetAgentId,
          serverKey,
        );
        return rows.map(deserializeRow);
      });
    },

    async removeBySubscriber(subscriberAgentId: string): Promise<AgentSubscription[]> {
      return database.write((sql) => {
        const rows = sql.all<SubscriptionRow>(
          `SELECT ${COLUMNS} FROM agent_subscriptions WHERE subscriber_agent_id = ?`,
          subscriberAgentId,
        );
        if (rows.length === 0) return [];
        sql.run("DELETE FROM agent_subscriptions WHERE subscriber_agent_id = ?", subscriberAgentId);
        return rows.map(deserializeRow);
      });
    },

    async removeByTarget(
      targetAgentId: string,
      targetServerId: string | null,
    ): Promise<AgentSubscription[]> {
      return database.write((sql) => {
        const serverKey = normalizeServerKey(targetServerId);
        const rows = sql.all<SubscriptionRow>(
          `SELECT ${COLUMNS} FROM agent_subscriptions ` +
            "WHERE target_agent_id = ? AND COALESCE(target_server_id, '') = ?",
          targetAgentId,
          serverKey,
        );
        if (rows.length === 0) return [];
        sql.run(
          "DELETE FROM agent_subscriptions " +
            "WHERE target_agent_id = ? AND COALESCE(target_server_id, '') = ?",
          targetAgentId,
          serverKey,
        );
        return rows.map(deserializeRow);
      });
    },
  };
}

const legacyFinishSubscriptionsSchema = z.array(
  z.object({
    id: z.string().min(1),
    callerAgentId: z.string().min(1),
    childAgentId: z.string().min(1),
    serverId: z.string().min(1).optional(),
    requireParentOwnership: z.boolean().optional(),
    followingSince: z.string().optional(),
    messageId: z.string().min(1).optional(),
    undeliveredReason: z.enum(RECIPIENT_CLOSURE_REASONS).optional(),
  }),
);

export interface LegacyUndeliveredNotice {
  callerAgentId: string;
  childAgentId: string;
  serverId: string | null;
  messageId: string | undefined;
  reason: RecipientClosureReason;
}

/**
 * One-time migration from legacy `$PASEO_HOME/finish-subscriptions.json` into SQLite
 * `agent_subscriptions`. Renames the legacy file to `finish-subscriptions.json.migrated` once
 * imported so in-flight watches survive upgrade without repeating migration.
 */
export async function migrateLegacyFinishSubscriptions(input: {
  paseoHome: string;
  serverId: string;
  store: AgentSubscriptionStore;
  logger: Logger;
  onLegacyUndelivered?: (notice: LegacyUndeliveredNotice) => Promise<void>;
}): Promise<number> {
  const legacyPath = join(input.paseoHome, "finish-subscriptions.json");
  let raw: string;
  try {
    raw = await readFile(legacyPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return 0;
    }
    input.logger.warn(
      { err: error, path: legacyPath },
      "Could not read legacy finish-subscriptions.json during migration",
    );
    return 0;
  }

  let records: z.infer<typeof legacyFinishSubscriptionsSchema>;
  try {
    records = legacyFinishSubscriptionsSchema.parse(JSON.parse(raw));
  } catch (error) {
    input.logger.warn(
      { err: error, path: legacyPath },
      "Could not parse legacy finish-subscriptions.json; skipping migration",
    );
    return 0;
  }

  let migrated = 0;
  for (const record of records) {
    const targetServerId =
      record.serverId && record.serverId !== input.serverId ? record.serverId : null;
    if (record.undeliveredReason) {
      await input.onLegacyUndelivered?.({
        callerAgentId: record.callerAgentId,
        childAgentId: record.childAgentId,
        serverId: targetServerId,
        messageId: record.messageId,
        reason: record.undeliveredReason,
      });
      continue;
    }
    // Drop legacy one-shot send_agent_prompt follows rather than turning them into permanent subscriptions.
    if (record.messageId) {
      continue;
    }
    await input.store.upsert({
      subscriberAgentId: record.callerAgentId,
      targetAgentId: record.childAgentId,
      targetServerId,
      boundToParent: record.requireParentOwnership === true,
    });
    migrated += 1;
  }

  try {
    await rename(legacyPath, `${legacyPath}.migrated`);
  } catch (error) {
    input.logger.warn(
      { err: error, path: legacyPath },
      "Migrated legacy finish-subscriptions.json but could not rename it",
    );
  }
  return migrated;
}
