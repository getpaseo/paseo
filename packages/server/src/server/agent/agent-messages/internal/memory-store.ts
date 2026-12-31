import { createKeyedSerializer } from "../../../keyed-serializer.js";
import type { AgentMessageQueueStore, PersistedQueuedMessage } from "../store.js";
import {
  assertValidRecipientId,
  clearHeldInQueue,
  clearQueue,
  clearUrgencyInQueue,
  cloneQueuedMessage,
  createEmptyRecipientQueueState,
  enqueueIntoQueue,
  markDispatchingInQueue,
  markHeldInQueue,
  promoteInQueue,
  removeFromQueue,
  revertDispatchingInQueue,
  sortAllQueuedMessages,
  withdrawFromQueue,
  type RecipientQueueState,
  type TransitionOutcome,
} from "./queue-state.js";

/** Creates an in-memory `AgentMessageQueueStore` for fast deterministic unit tests. */
export function createMemoryAgentMessageQueueStore(): AgentMessageQueueStore {
  const queues = new Map<string, RecipientQueueState>();
  const serializer = createKeyedSerializer();

  async function mutate<Result>(
    recipientId: string,
    transition: (current: RecipientQueueState) => TransitionOutcome<Result>,
  ): Promise<Result> {
    assertValidRecipientId(recipientId);
    return serializer.run(recipientId, async () => {
      const current = queues.get(recipientId) ?? createEmptyRecipientQueueState();
      const outcome = transition(current);
      if (outcome.changed) {
        queues.set(recipientId, outcome.nextState);
      }
      return outcome.result;
    });
  }

  return {
    async listAll() {
      await serializer.drainAll();
      const all: PersistedQueuedMessage[] = [];
      for (const state of queues.values()) {
        for (const item of state.items) {
          all.push(cloneQueuedMessage(item));
        }
      }
      return sortAllQueuedMessages(all);
    },
    async listByRecipient(recipientId) {
      assertValidRecipientId(recipientId);
      return serializer.run(recipientId, async () => {
        const state = queues.get(recipientId);
        return state ? state.items.map(cloneQueuedMessage) : [];
      });
    },
    enqueue: (input) => mutate(input.recipientId, (current) => enqueueIntoQueue(current, input)),
    markDispatching: (recipientId, ids, attemptedAt) =>
      mutate(recipientId, (current) => markDispatchingInQueue(current, ids, attemptedAt)),
    revertDispatching: (recipientId, ids) =>
      mutate(recipientId, (current) => revertDispatchingInQueue(current, ids)),
    markHeld: (recipientId) => mutate(recipientId, (current) => markHeldInQueue(current)),
    clearHeld: (recipientId) => mutate(recipientId, (current) => clearHeldInQueue(current)),
    clearUrgency: (recipientId, ids) =>
      mutate(recipientId, (current) => clearUrgencyInQueue(current, ids)),
    promote: (recipientId, targetId, urgency, protectManaged) =>
      mutate(recipientId, (current) => promoteInQueue(current, targetId, urgency, protectManaged)),
    withdraw: (recipientId, id) => mutate(recipientId, (current) => withdrawFromQueue(current, id)),
    remove: (recipientId, ids) => mutate(recipientId, (current) => removeFromQueue(current, ids)),
    clearRecipient: (recipientId) => mutate(recipientId, (current) => clearQueue(current)),
  };
}
