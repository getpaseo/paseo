import { randomUUID } from "node:crypto";
import type {
  AgentSubscription,
  AgentSubscriptionReceipt,
  AgentSubscriptionReceiptFilter,
  AgentSubscriptionStore,
  AgentSubscriptionUpsertInput,
  RecordAgentSubscriptionReceiptInput,
} from "../store.js";

const RECEIPT_RETENTION_MS = 30 * 24 * 60 * 60_000;

function receiptKey(
  input: Pick<
    AgentSubscriptionReceipt,
    "subscriberAgentId" | "targetAgentId" | "targetServerId" | "turnId" | "reason"
  >,
): string {
  return JSON.stringify([
    input.subscriberAgentId,
    input.targetAgentId,
    input.targetServerId ?? "",
    input.turnId,
    input.reason,
  ]);
}

function edgeKey(
  subscriberAgentId: string,
  targetAgentId: string,
  targetServerId: string | null,
): string {
  return JSON.stringify([subscriberAgentId, targetAgentId, targetServerId ?? ""]);
}

export function createMemoryAgentSubscriptionStore(): AgentSubscriptionStore {
  const byId = new Map<string, AgentSubscription>();
  const idByEdge = new Map<string, string>();
  const receiptsById = new Map<string, AgentSubscriptionReceipt>();
  const receiptIdByKey = new Map<string, string>();

  function clone<T extends AgentSubscription | AgentSubscriptionReceipt>(record: T): T {
    return { ...record };
  }

  return {
    async list() {
      return [...byId.values()].map(clone);
    },

    async listBySubscriber(subscriberAgentId) {
      return [...byId.values()]
        .filter((record) => record.subscriberAgentId === subscriberAgentId)
        .map(clone);
    },

    async listByTarget(targetAgentId, targetServerId) {
      return [...byId.values()]
        .filter(
          (record) =>
            record.targetAgentId === targetAgentId && record.targetServerId === targetServerId,
        )
        .map(clone);
    },

    async get(subscriberAgentId, targetAgentId, targetServerId) {
      const id = idByEdge.get(edgeKey(subscriberAgentId, targetAgentId, targetServerId));
      const existing = id ? byId.get(id) : undefined;
      return existing ? clone(existing) : null;
    },

    async upsert(input: AgentSubscriptionUpsertInput) {
      const now = new Date().toISOString();
      const key = edgeKey(input.subscriberAgentId, input.targetAgentId, input.targetServerId);
      const existingId = idByEdge.get(key);
      const existing = existingId ? byId.get(existingId) : undefined;
      if (existing) {
        const updated: AgentSubscription = {
          ...existing,
          boundToParent: input.boundToParent,
          lastNotifiedTurnId:
            input.lastNotifiedTurnId !== undefined
              ? input.lastNotifiedTurnId
              : existing.lastNotifiedTurnId,
          updatedAt: now,
        };
        byId.set(existing.id, updated);
        return clone(updated);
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
      byId.set(record.id, record);
      idByEdge.set(key, record.id);
      return clone(record);
    },

    async updateLastNotifiedTurnId(id, turnId) {
      const existing = byId.get(id);
      if (!existing) return;
      byId.set(id, {
        ...existing,
        lastNotifiedTurnId: turnId,
        updatedAt: new Date().toISOString(),
      });
    },

    async recordReceipt(input: RecordAgentSubscriptionReceiptInput) {
      const now = new Date().toISOString();
      const cutoff = Date.parse(now) - RECEIPT_RETENTION_MS;
      for (const [id, receipt] of receiptsById) {
        if (Date.parse(receipt.deliveredAt) < cutoff) {
          receiptsById.delete(id);
          receiptIdByKey.delete(receiptKey(receipt));
        }
      }
      const existingSub = byId.get(input.subscriptionId);
      if (existingSub) {
        byId.set(input.subscriptionId, {
          ...existingSub,
          lastNotifiedTurnId: input.turnId,
          updatedAt: now,
        });
      }
      const key = receiptKey(input);
      const existingId = receiptIdByKey.get(key);
      const existing = existingId ? receiptsById.get(existingId) : undefined;
      const receipt: AgentSubscriptionReceipt = {
        id: existingId ?? randomUUID(),
        subscriberAgentId: input.subscriberAgentId,
        targetAgentId: input.targetAgentId,
        targetServerId: input.targetServerId,
        turnId: input.turnId,
        reason: input.reason,
        messageId: input.messageId,
        deliveredAt:
          existing && existing.messageId === input.messageId ? existing.deliveredAt : now,
        subscriberInternal: input.subscriberInternal ?? false,
        targetInternal: input.targetInternal ?? false,
      };
      receiptsById.set(receipt.id, receipt);
      receiptIdByKey.set(key, receipt.id);
      return clone(receipt);
    },

    async listReceipts(filter: AgentSubscriptionReceiptFilter = {}) {
      const limit = Math.min(Math.max(filter.limit ?? 100, 1), 501);
      const offset = Math.max(filter.offset ?? 0, 0);
      const cutoff = Date.now() - RECEIPT_RETENTION_MS;
      return [...receiptsById.entries()]
        .map(([id, receipt], index) => ({ id, receipt, index }))
        .filter(
          ({ receipt }) =>
            Date.parse(receipt.deliveredAt) >= cutoff &&
            (!filter.excludeInternal || (!receipt.subscriberInternal && !receipt.targetInternal)) &&
            (filter.subscriberAgentId === undefined ||
              receipt.subscriberAgentId === filter.subscriberAgentId) &&
            (filter.targetAgentId === undefined ||
              receipt.targetAgentId === filter.targetAgentId) &&
            (filter.targetServerId === undefined ||
              receipt.targetServerId === filter.targetServerId) &&
            (filter.turnId === undefined || receipt.turnId === filter.turnId),
        )
        .sort(
          (a, b) => b.receipt.deliveredAt.localeCompare(a.receipt.deliveredAt) || b.index - a.index,
        )
        .slice(offset, offset + limit)
        .map(({ receipt }) => clone(receipt));
    },

    async remove(id) {
      const existing = byId.get(id);
      if (!existing) return false;
      byId.delete(id);
      idByEdge.delete(
        edgeKey(existing.subscriberAgentId, existing.targetAgentId, existing.targetServerId),
      );
      return true;
    },

    async removeEdge(subscriberAgentId, targetAgentId, targetServerId) {
      const key = edgeKey(subscriberAgentId, targetAgentId, targetServerId);
      const id = idByEdge.get(key);
      if (!id) return false;
      idByEdge.delete(key);
      byId.delete(id);
      return true;
    },

    async removeParentBoundForTarget(targetAgentId, targetServerId) {
      const removed: AgentSubscription[] = [];
      for (const record of byId.values()) {
        if (
          record.targetAgentId === targetAgentId &&
          record.targetServerId === targetServerId &&
          record.boundToParent
        ) {
          removed.push(clone(record));
        }
      }
      for (const record of removed) {
        byId.delete(record.id);
        idByEdge.delete(
          edgeKey(record.subscriberAgentId, record.targetAgentId, record.targetServerId),
        );
      }
      return removed;
    },

    async removeBySubscriber(subscriberAgentId) {
      const removed: AgentSubscription[] = [];
      for (const record of byId.values()) {
        if (record.subscriberAgentId === subscriberAgentId) {
          removed.push(clone(record));
        }
      }
      for (const record of removed) {
        byId.delete(record.id);
        idByEdge.delete(
          edgeKey(record.subscriberAgentId, record.targetAgentId, record.targetServerId),
        );
      }
      return removed;
    },

    async removeByTarget(targetAgentId, targetServerId) {
      const removed: AgentSubscription[] = [];
      for (const record of byId.values()) {
        if (record.targetAgentId === targetAgentId && record.targetServerId === targetServerId) {
          removed.push(clone(record));
        }
      }
      for (const record of removed) {
        byId.delete(record.id);
        idByEdge.delete(
          edgeKey(record.subscriberAgentId, record.targetAgentId, record.targetServerId),
        );
      }
      return removed;
    },
  };
}
