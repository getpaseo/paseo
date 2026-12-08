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
 * Removes the promoted dispatch batch from the tray immediately and clears any paused banner while
 * the host promotes it. User rows stay hidden via the viewed timeline/submissions once committed,
 * so settlement only waits for `held` to clear (and for any non-user rows to leave the host queue),
 * avoiding a redundant catch-up sync round-trip.
 */
export function optimisticPromoteAgentQueueItems(
  client: Pick<SyncClient, "sync">,
  agentId: string,
  input: {
    removeIds: readonly string[];
    waitForRemovalIds?: readonly string[];
  },
): SyncOptimisticHandle {
  const removed = new Set(input.removeIds);
  const waitForRemoval = input.waitForRemovalIds ?? [];
  return client.sync(AgentQueueCollection, { agentId }).optimistic({
    apply: (state) => {
      if (!state) return state;
      const byId = new Map(state.byId);
      let changed = state.meta.held;
      for (const id of removed) {
        if (byId.delete(id)) changed = true;
      }
      if (!changed) return state;
      return buildQueueState(byId, { held: false });
    },
    settled: (authoritative) => {
      if (authoritative.meta.held) return false;
      if (waitForRemoval.length > 0) {
        return waitForRemoval.every((id) => !authoritative.byId.has(id));
      }
      return true;
    },
  });
}
