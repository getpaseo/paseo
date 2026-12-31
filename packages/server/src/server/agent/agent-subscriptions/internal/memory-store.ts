import { randomUUID } from "node:crypto";
import type {
  AgentSubscription,
  AgentSubscriptionStore,
  AgentSubscriptionUpsertInput,
} from "../store.js";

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

  function clone(record: AgentSubscription): AgentSubscription {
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
        ...(input.managedCompletion && { managedCompletion: true }),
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
