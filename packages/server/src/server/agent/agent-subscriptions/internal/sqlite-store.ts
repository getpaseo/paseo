import { randomUUID } from "node:crypto";
import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "pino";
import { z } from "zod";
import type { DaemonDatabase, SchemaModule } from "../../../database/index.js";
import {
  RECIPIENT_CLOSURE_REASONS,
  enqueueInTransaction,
  type EnqueueStoreInput,
  type RecipientClosureReason,
} from "../../agent-messages/index.js";
import type {
  AgentSubscription,
  AgentSubscriptionStore,
  AgentSubscriptionUpsertInput,
} from "../store.js";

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

/** The durable agent subscriptions schema in the daemon database. */
export const agentSubscriptionsSchema: SchemaModule = {
  name: "agent_subscriptions",
  migrations: [
    { up: (sql) => sql.exec(SCHEMA_V1) },
    {
      up: (sql) =>
        sql.exec(
          "ALTER TABLE agent_subscriptions ADD COLUMN managed_completion INTEGER NOT NULL DEFAULT 0 CHECK (managed_completion IN (0, 1))",
        ),
    },
  ],
};

interface SubscriptionRow {
  id: string;
  subscriber_agent_id: string;
  target_agent_id: string;
  target_server_id: string | null;
  bound_to_parent: number;
  managed_completion: number;
  last_notified_turn_id: string | null;
  created_at: string;
  updated_at: string;
}

const COLUMNS =
  "id, subscriber_agent_id, target_agent_id, target_server_id, bound_to_parent, " +
  "managed_completion, last_notified_turn_id, created_at, updated_at";

function deserializeRow(row: SubscriptionRow): AgentSubscription {
  return {
    id: row.id,
    subscriberAgentId: row.subscriber_agent_id,
    targetAgentId: row.target_agent_id,
    targetServerId: row.target_server_id,
    boundToParent: row.bound_to_parent === 1,
    ...(row.managed_completion === 1 && { managedCompletion: true }),
    lastNotifiedTurnId: row.last_notified_turn_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** The queue owns this outcome only after both writes commit. No async store calls here. */
export function commitManagedCompletion(
  database: DaemonDatabase,
  record: AgentSubscription,
  token: string,
  message: EnqueueStoreInput,
): "inserted" | "duplicate" | "full" {
  return database.write((sql) => {
    const edge = sql.get<{ last_notified_turn_id: string | null }>(
      "SELECT last_notified_turn_id FROM agent_subscriptions WHERE id = ? AND subscriber_agent_id = ? " +
        "AND target_agent_id = ? AND target_server_id IS NULL AND managed_completion = 1",
      record.id,
      record.subscriberAgentId,
      record.targetAgentId,
    );
    if (!edge) throw new Error("Managed subscription no longer exists");
    if (edge.last_notified_turn_id === token) return "duplicate";
    if (edge.last_notified_turn_id !== record.lastNotifiedTurnId) {
      throw new Error("Stale managed subscription cursor");
    }
    const result = enqueueInTransaction({ sql, message });
    if (result.status === "full") return "full";
    // The key contains the edge, reason and token, but an unrelated sender can reuse it.
    if (
      result.status === "conflict" ||
      (result.status === "duplicate" &&
        (result.record.source?.kind !== "agent-notification" ||
          !result.record.source.managedCompletion ||
          result.record.source.agentId !== record.targetAgentId ||
          message.source?.kind !== "agent-notification" ||
          result.record.source.serverId !== message.source.serverId ||
          result.record.source.event !== message.source.event ||
          result.record.text !== message.text))
    ) {
      throw new Error("agent_request_key_conflict");
    }
    const updated = sql.run(
      "UPDATE agent_subscriptions SET last_notified_turn_id = ?, updated_at = ? " +
        "WHERE id = ? AND last_notified_turn_id IS ?",
      token,
      new Date().toISOString(),
      record.id,
      record.lastNotifiedTurnId,
    );
    if (updated.changes !== 1) throw new Error("Managed subscription cursor update failed");
    return result.status;
  });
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
          ...(input.managedCompletion && { managedCompletion: true }),
          lastNotifiedTurnId: input.lastNotifiedTurnId ?? null,
          createdAt: now,
          updatedAt: now,
        };
        sql.run(
          `INSERT INTO agent_subscriptions (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          record.id,
          record.subscriberAgentId,
          record.targetAgentId,
          record.targetServerId,
          record.boundToParent ? 1 : 0,
          record.managedCompletion ? 1 : 0,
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
