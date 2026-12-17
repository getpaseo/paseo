import {
  MAX_AGENT_QUEUE_DEPTH,
  type EnqueueStoreInput,
  type EnqueueStoreResult,
  type PersistedQueuedMessage,
  type PromoteStoreResult,
  type QueuedMessageUrgency,
  type WithdrawStoreResult,
} from "../store.js";

const RECIPIENT_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

export interface RecipientQueueState {
  nextSeq: number;
  items: PersistedQueuedMessage[];
}

export interface TransitionOutcome<Result> {
  nextState: RecipientQueueState;
  changed: boolean;
  result: Result;
}

export function assertValidRecipientId(recipientId: string): void {
  if (!RECIPIENT_ID_PATTERN.test(recipientId)) {
    throw new Error(`Invalid agent queue recipient id: ${recipientId}`);
  }
}

export function createEmptyRecipientQueueState(nextSeq = 1): RecipientQueueState {
  return { nextSeq, items: [] };
}

export function cloneQueuedMessage(record: PersistedQueuedMessage): PersistedQueuedMessage {
  const cloned: PersistedQueuedMessage = {
    id: record.id,
    recipientId: record.recipientId,
    seq: record.seq,
    enqueuedAt: record.enqueuedAt,
    text: record.text,
    attachments: structuredClone(record.attachments),
    source: record.source ? structuredClone(record.source) : null,
    unarchive: record.unarchive,
    clearPendingPermissions: record.clearPendingPermissions,
    urgency: record.urgency,
    held: record.held,
    state: record.state,
  };
  if (record.sessionMode !== undefined) {
    cloned.sessionMode = record.sessionMode;
  }
  if (record.providerSwitch !== undefined) {
    cloned.providerSwitch = structuredClone(record.providerSwitch);
  }
  if (record.deliveryClass !== undefined) {
    cloned.deliveryClass = record.deliveryClass;
  }
  if (record.maxQueueWaitMs !== undefined) {
    cloned.maxQueueWaitMs = record.maxQueueWaitMs;
  }
  if (record.originTransport !== undefined) {
    cloned.originTransport = record.originTransport;
  }
  if (record.dispatchAttemptedAt !== undefined) {
    cloned.dispatchAttemptedAt = record.dispatchAttemptedAt;
  }
  if (record.fingerprint !== undefined) {
    cloned.fingerprint = record.fingerprint;
  }
  return cloned;
}

export function sortQueuedMessages(items: PersistedQueuedMessage[]): PersistedQueuedMessage[] {
  return items.sort((left, right) => left.seq - right.seq);
}

export function sortAllQueuedMessages(items: PersistedQueuedMessage[]): PersistedQueuedMessage[] {
  return items.sort((left, right) => {
    if (left.recipientId < right.recipientId) return -1;
    if (left.recipientId > right.recipientId) return 1;
    return left.seq - right.seq;
  });
}

/** Runs async operations sequentially per key while cleaning up idle queue tails. */
export function createKeyedSerializer() {
  const pending = new Map<string, Promise<void>>();

  async function run<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = pending.get(key) ?? Promise.resolve();
    const result = previous.then(action);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    pending.set(key, tail);
    try {
      return await result;
    } finally {
      if (pending.get(key) === tail) {
        pending.delete(key);
      }
    }
  }

  async function drainAll(): Promise<void> {
    while (pending.size > 0) {
      await Promise.all(Array.from(pending.values()));
    }
  }

  return { run, drainAll };
}

export function enqueueIntoQueue(
  current: RecipientQueueState,
  input: EnqueueStoreInput,
): TransitionOutcome<EnqueueStoreResult> {
  if (!input.id) {
    throw new Error("Queued message id must be non-empty");
  }
  if (!input.enqueuedAt) {
    throw new Error("Queued message enqueuedAt must be non-empty");
  }

  const existing = current.items.find((item) => item.id === input.id);
  if (existing) {
    if (existing.fingerprint !== input.fingerprint) {
      return { nextState: current, changed: false, result: { status: "conflict" } };
    }
    return {
      nextState: current,
      changed: false,
      result: { status: "duplicate", record: cloneQueuedMessage(existing) },
    };
  }

  if (current.items.length >= MAX_AGENT_QUEUE_DEPTH) {
    return {
      nextState: current,
      changed: false,
      result: { status: "full", limit: MAX_AGENT_QUEUE_DEPTH },
    };
  }

  const insertIndex = input.insertBeforeId
    ? current.items.findIndex((item) => item.id === input.insertBeforeId)
    : -1;
  const items = current.items.map(cloneQueuedMessage);
  let seq = current.nextSeq;
  if (insertIndex >= 0) {
    seq = items[insertIndex]!.seq;
  }

  const record: PersistedQueuedMessage = {
    id: input.id,
    recipientId: input.recipientId,
    seq,
    enqueuedAt: input.enqueuedAt,
    text: input.text,
    attachments: structuredClone(input.attachments),
    source: input.source ? structuredClone(input.source) : null,
    unarchive: input.unarchive,
    clearPendingPermissions: input.clearPendingPermissions,
    urgency: input.urgency,
    held: input.held,
    state: "queued",
    ...(input.sessionMode !== undefined ? { sessionMode: input.sessionMode } : {}),
    ...(input.providerSwitch !== undefined
      ? { providerSwitch: structuredClone(input.providerSwitch) }
      : {}),
    ...(input.deliveryClass !== undefined ? { deliveryClass: input.deliveryClass } : {}),
    ...(input.maxQueueWaitMs !== undefined ? { maxQueueWaitMs: input.maxQueueWaitMs } : {}),
    ...(input.originTransport !== undefined ? { originTransport: input.originTransport } : {}),
    ...(input.fingerprint !== undefined ? { fingerprint: input.fingerprint } : {}),
  };

  if (insertIndex >= 0) {
    items.splice(insertIndex, 0, record);
    for (let index = insertIndex + 1; index < items.length; index += 1) {
      items[index]!.seq = Math.max(items[index]!.seq, items[index - 1]!.seq + 1);
    }
    const maxSeq = items[items.length - 1]!.seq;
    return {
      nextState: {
        nextSeq: Math.max(current.nextSeq + 1, maxSeq + 1),
        items,
      },
      changed: true,
      result: { status: "inserted", record: cloneQueuedMessage(record) },
    };
  }

  return {
    nextState: {
      nextSeq: current.nextSeq + 1,
      items: sortQueuedMessages([...items, record]),
    },
    changed: true,
    result: { status: "inserted", record: cloneQueuedMessage(record) },
  };
}

export function markDispatchingInQueue(
  current: RecipientQueueState,
  ids: readonly string[],
  attemptedAt: string,
): TransitionOutcome<PersistedQueuedMessage[]> {
  if (ids.length === 0 || current.items.length === 0) {
    return { nextState: current, changed: false, result: [] };
  }
  if (!attemptedAt) {
    throw new Error("attemptedAt must be non-empty");
  }

  const targetIds = new Set(ids);
  const transitioned: PersistedQueuedMessage[] = [];
  let changed = false;

  const nextItems = current.items.map((item) => {
    const copy = cloneQueuedMessage(item);
    if (targetIds.has(copy.id) && copy.state === "queued") {
      copy.state = "dispatching";
      copy.dispatchAttemptedAt = attemptedAt;
      changed = true;
      transitioned.push(cloneQueuedMessage(copy));
    }
    return copy;
  });

  if (!changed) {
    return { nextState: current, changed: false, result: [] };
  }

  return {
    nextState: { nextSeq: current.nextSeq, items: nextItems },
    changed: true,
    result: sortQueuedMessages(transitioned),
  };
}

export function revertDispatchingInQueue(
  current: RecipientQueueState,
  ids: readonly string[],
): TransitionOutcome<void> {
  if (ids.length === 0 || current.items.length === 0) {
    return { nextState: current, changed: false, result: undefined };
  }

  const targetIds = new Set(ids);
  let changed = false;

  const nextItems = current.items.map((item) => {
    const copy = cloneQueuedMessage(item);
    if (targetIds.has(copy.id) && copy.state === "dispatching") {
      copy.state = "queued";
      delete copy.dispatchAttemptedAt;
      changed = true;
    }
    return copy;
  });

  if (!changed) {
    return { nextState: current, changed: false, result: undefined };
  }

  return {
    nextState: { nextSeq: current.nextSeq, items: nextItems },
    changed: true,
    result: undefined,
  };
}

export function clearUrgencyInQueue(
  current: RecipientQueueState,
  ids: readonly string[],
): TransitionOutcome<void> {
  if (ids.length === 0 || current.items.length === 0) {
    return { nextState: current, changed: false, result: undefined };
  }

  const targetIds = new Set(ids);
  let changed = false;
  const nextItems = current.items.map((item) => {
    const copy = cloneQueuedMessage(item);
    if (targetIds.has(copy.id) && copy.urgency !== null) {
      copy.urgency = null;
      changed = true;
    }
    return copy;
  });

  if (!changed) {
    return { nextState: current, changed: false, result: undefined };
  }

  return {
    nextState: { nextSeq: current.nextSeq, items: nextItems },
    changed: true,
    result: undefined,
  };
}

export function markHeldInQueue(
  current: RecipientQueueState,
): TransitionOutcome<PersistedQueuedMessage[]> {
  if (current.items.length === 0) {
    return { nextState: current, changed: false, result: [] };
  }

  let changed = false;
  const nextItems = current.items.map((item) => {
    const copy = cloneQueuedMessage(item);
    if (!copy.held || copy.urgency !== null) {
      copy.held = true;
      copy.urgency = null;
      changed = true;
    }
    return copy;
  });

  if (!changed) {
    return {
      nextState: current,
      changed: false,
      result: current.items.map(cloneQueuedMessage),
    };
  }

  return {
    nextState: { nextSeq: current.nextSeq, items: nextItems },
    changed: true,
    result: nextItems.map(cloneQueuedMessage),
  };
}

export function clearHeldInQueue(current: RecipientQueueState): TransitionOutcome<void> {
  if (current.items.length === 0) {
    return { nextState: current, changed: false, result: undefined };
  }

  let changed = false;
  const nextItems = current.items.map((item) => {
    const copy = cloneQueuedMessage(item);
    if (copy.held) {
      copy.held = false;
      changed = true;
    }
    return copy;
  });

  if (!changed) {
    return { nextState: current, changed: false, result: undefined };
  }

  return {
    nextState: { nextSeq: current.nextSeq, items: nextItems },
    changed: true,
    result: undefined,
  };
}

export function promoteInQueue(
  current: RecipientQueueState,
  targetId: string,
  urgency: QueuedMessageUrgency,
): TransitionOutcome<PromoteStoreResult> {
  const targetIndex = current.items.findIndex((item) => item.id === targetId);
  if (targetIndex === -1) {
    return { nextState: current, changed: false, result: { status: "not_found" } };
  }

  if (current.items[targetIndex]!.state === "dispatching") {
    return { nextState: current, changed: false, result: { status: "already_dispatching" } };
  }

  let changed = false;
  const promoted: PersistedQueuedMessage[] = [];
  const nextItems = current.items.map((item, index) => {
    const copy = cloneQueuedMessage(item);
    // Prefix 0..targetIndex advances in FIFO admission order; items already
    // dispatching stay in flight untouched while queued items are released.
    if (index <= targetIndex && copy.state === "queued") {
      if (copy.held || copy.urgency !== urgency) {
        copy.held = false;
        copy.urgency = urgency;
        changed = true;
      }
      promoted.push(cloneQueuedMessage(copy));
    }
    return copy;
  });

  return {
    nextState: changed ? { nextSeq: current.nextSeq, items: nextItems } : current,
    changed,
    result: {
      status: "promoted",
      promoted,
      items: nextItems.map(cloneQueuedMessage),
    },
  };
}

export function withdrawFromQueue(
  current: RecipientQueueState,
  id: string,
): TransitionOutcome<WithdrawStoreResult> {
  const index = current.items.findIndex((item) => item.id === id);
  if (index === -1) {
    return { nextState: current, changed: false, result: { status: "not_found" } };
  }

  const candidate = current.items[index]!;
  if (candidate.state === "dispatching") {
    return { nextState: current, changed: false, result: { status: "already_dispatching" } };
  }

  const nextItems = current.items
    .filter((item) => item.id !== id)
    .map((item) => cloneQueuedMessage(item));

  return {
    nextState: { nextSeq: current.nextSeq, items: nextItems },
    changed: true,
    result: { status: "withdrawn", item: cloneQueuedMessage(candidate) },
  };
}

export function removeFromQueue(
  current: RecipientQueueState,
  ids: readonly string[],
): TransitionOutcome<void> {
  if (ids.length === 0 || current.items.length === 0) {
    return { nextState: current, changed: false, result: undefined };
  }

  const targetIds = new Set(ids);
  const nextItems = current.items.filter((item) => !targetIds.has(item.id)).map(cloneQueuedMessage);

  if (nextItems.length === current.items.length) {
    return { nextState: current, changed: false, result: undefined };
  }

  return {
    nextState: { nextSeq: current.nextSeq, items: nextItems },
    changed: true,
    result: undefined,
  };
}

export function clearQueue(
  current: RecipientQueueState,
): TransitionOutcome<PersistedQueuedMessage[]> {
  if (current.items.length === 0) {
    return { nextState: current, changed: false, result: [] };
  }

  const removed = current.items.map(cloneQueuedMessage);
  return {
    nextState: createEmptyRecipientQueueState(current.nextSeq),
    changed: true,
    result: removed,
  };
}
