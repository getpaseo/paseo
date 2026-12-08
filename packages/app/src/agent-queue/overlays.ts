import {
  AgentQueueCollection,
  type CollectionState,
  type PaseoAgentQueueItem,
  type SyncOptimisticHandle,
} from "@getpaseo/client";
import type { SyncClient } from "@/sync";

type QueueCollectionState = CollectionState<PaseoAgentQueueItem, { held: boolean }>;

function buildQueueState(
  byId: Map<string, PaseoAgentQueueItem>,
  meta: { held: boolean },
): QueueCollectionState {
  const items = Array.from(byId.values());
  if (AgentQueueCollection.compare) items.sort(AgentQueueCollection.compare);
  return { items, byId, meta };
}

/**
 * Shows a newly queued message immediately in FIFO order and clears any paused banner until the
 * host confirms or rejects the send.
 */
export function optimisticEnqueueAgentMessage(
  client: Pick<SyncClient, "sync">,
  agentId: string,
  item: Omit<PaseoAgentQueueItem, "seq">,
): SyncOptimisticHandle {
  return client.sync(AgentQueueCollection, { agentId }).optimistic({
    key: item.id,
    apply: (state) => {
      if (state?.byId.has(item.id)) return state;
      let maxSeq = 0;
      if (state) {
        for (const existing of state.items) {
          if (existing.seq > maxSeq) maxSeq = existing.seq;
        }
      }
      const byId = new Map(state?.byId);
      byId.set(item.id, { ...item, seq: maxSeq + 1 });
      return buildQueueState(byId, { held: false });
    },
    settled: (authoritative) => authoritative.byId.has(item.id),
  });
}

/** Hides a withdrawn or cancelled row until the host update removes it. */
export function optimisticRemoveAgentQueueItem(
  client: Pick<SyncClient, "sync">,
  agentId: string,
  messageId: string,
): SyncOptimisticHandle {
  return client.sync(AgentQueueCollection, { agentId }).optimistic({
    apply: (state) => {
      if (!state || !state.byId.has(messageId)) return state;
      const byId = new Map(state.byId);
      byId.delete(messageId);
      return {
        items: state.items.filter((item) => item.id !== messageId),
        byId,
        meta: state.meta,
      };
    },
    settled: (authoritative) => !authoritative.byId.has(messageId),
  });
}

/**
 * Marks the promoted row dispatching while keeping `meta.held` steady until the host dispatches or
 * settles it, so clicking Send now never drops the paused banner before the prompt lands.
 */
export function optimisticPromoteAgentQueueItem(
  client: Pick<SyncClient, "sync">,
  agentId: string,
  messageId: string,
): SyncOptimisticHandle {
  let heldWhilePromoting: boolean | null = null;
  return client.sync(AgentQueueCollection, { agentId }).optimistic({
    apply: (state) => {
      if (!state) return state;
      if (heldWhilePromoting === null) {
        heldWhilePromoting = state.meta.held;
      }
      const existing = state.byId.get(messageId);
      const nextHeld = heldWhilePromoting ? true : state.meta.held;
      if (!existing) {
        return state.meta.held === nextHeld
          ? state
          : buildQueueState(new Map(state.byId), { held: nextHeld });
      }
      if (existing.state === "dispatching" && state.meta.held === nextHeld) return state;
      const byId = new Map(state.byId);
      byId.set(messageId, { ...existing, state: "dispatching" });
      return buildQueueState(byId, { held: nextHeld });
    },
    settled: (authoritative) => {
      const item = authoritative.byId.get(messageId);
      return !item || item.state === "dispatching" || !authoritative.meta.held;
    },
  });
}
