export interface EntitySlotPatch<TEntity> {
  /** Coalescing slot key (e.g. `"thinking"`, `"option:fast_mode"`). */
  slot: string;
  /** Projects this slot's optimistic state onto a base entity snapshot. */
  apply: (entity: TEntity) => TEntity;
  /**
   * Returns true once the remote base reflects this slot. When provided and still false after
   * `send()` resolves, the slot stays overlaid until the base catches up or `syncTimeoutMs` elapses.
   */
  isSynced?: (base: TEntity) => boolean;
}

export interface EntityWrite<TEntity, TResult> {
  /** Entity owning the serialized mutation queue (e.g. `${serverId}:${agentId}`). */
  entityKey: string;
  /**
   * Optimistic slot patches owned by this write. A single-slot non-barrier write coalesces with
   * the latest queued write for the same slot unless a barrier write sits between them.
   */
  patches: readonly EntitySlotPatch<TEntity>[];
  /** Stops later writes from coalescing ahead of this write (e.g. model change or config bundle). */
  barrier?: boolean;
  /** Sends the write to the remote owner. */
  send: () => Promise<TResult>;
}

export interface EntityOverlayAdapter<TEntity> {
  setOverlay: (entityKey: string, apply: ((base: TEntity) => TEntity) | null) => void;
  getBase: (entityKey: string) => TEntity | null;
  subscribeBase?: (listener: () => void) => () => void;
  /** Optional identity token (e.g. `client` + `provider`); changing it drops stale pending work. */
  getEpoch?: (entityKey: string) => unknown;
  syncTimeoutMs?: number;
}

export type EntityWriteOutcome<TResult> =
  | { status: "applied"; result: TResult }
  | { status: "superseded" };

export interface EntityMutationQueue<TEntity> {
  write: <TResult>(input: EntityWrite<TEntity, TResult>) => Promise<EntityWriteOutcome<TResult>>;
  clearEntity: (entityKey: string) => void;
  clearPrefix: (prefix: string) => void;
}

interface SlotState<TEntity> {
  slot: string;
  version: number;
  apply: (entity: TEntity) => TEntity;
  phase: "pending" | "awaiting-sync";
  isSynced?: (base: TEntity) => boolean;
  timer?: ReturnType<typeof setTimeout>;
}

interface QueuedWrite<TEntity> {
  patches: readonly EntitySlotPatch<TEntity>[];
  versions: readonly number[];
  barrier: boolean;
  send: () => Promise<unknown>;
  resolve: (outcome: EntityWriteOutcome<unknown>) => void;
  reject: (error: unknown) => void;
}

interface EntityQueueState<TEntity> {
  epoch: unknown;
  /** Maintained in strictly ascending `version` order. */
  slots: Array<SlotState<TEntity>>;
  awaitingSyncCount: number;
  queue: Array<QueuedWrite<TEntity>>;
  running: boolean;
}

const DEFAULT_SYNC_TIMEOUT_MS = 1000;

/**
 * Serialized, coalescing optimistic write queue for any replicated entity. Keeps pending patches
 * projected on top of incoming remote updates, skips superseded intermediate writes, and rolls
 * back cleanly when the latest write fails.
 */
export function createEntityMutationQueue<TEntity>(
  adapter: EntityOverlayAdapter<TEntity>,
): EntityMutationQueue<TEntity> {
  const syncTimeoutMs = adapter.syncTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;
  const entities = new Map<string, EntityQueueState<TEntity>>();
  let nextVersion = 0;
  let stopWatchingBase: (() => void) | null = null;
  let reconcilePendingKeys: string[] | undefined;
  let reconcilePendingDrop: boolean[] | undefined;

  function clearTimer(slot: SlotState<TEntity> | undefined): void {
    if (slot?.timer !== undefined) {
      clearTimeout(slot.timer);
      slot.timer = undefined;
    }
  }

  function findSlotIndex(slots: Array<SlotState<TEntity>>, slotKey: string): number {
    for (let i = 0; i < slots.length; i += 1) {
      if (slots[i].slot === slotKey) return i;
    }
    return -1;
  }

  function removeSlotAt(entry: EntityQueueState<TEntity>, idx: number): void {
    const slots = entry.slots;
    const slot = slots[idx];
    clearTimer(slot);
    if (slot.phase === "awaiting-sync") entry.awaitingSyncCount -= 1;
    const last = slots.length - 1;
    for (let j = idx; j < last; j += 1) {
      slots[j] = slots[j + 1];
    }
    slots.length = last;
  }

  function syncWatcher(): void {
    if (!adapter.subscribeBase) return;
    if (entities.size > 0) {
      stopWatchingBase ??= adapter.subscribeBase(reconcile);
    } else if (stopWatchingBase) {
      stopWatchingBase();
      stopWatchingBase = null;
    }
  }

  function publish(entityKey: string): void {
    const entry = entities.get(entityKey);
    const size = entry ? entry.slots.length : 0;
    if (!entry || size === 0) {
      adapter.setOverlay(entityKey, null);
      if (entry && !entry.running && entry.queue.length === 0) entities.delete(entityKey);
      syncWatcher();
      return;
    }
    // `entry.slots` is maintained in ascending `version` order, so index order is already
    // the exact overlay application order with no sorting needed.
    const slots = entry.slots;
    if (size === 1) {
      adapter.setOverlay(entityKey, slots[0].apply);
      syncWatcher();
      return;
    }
    if (size === 2) {
      const firstApply = slots[0].apply;
      const secondApply = slots[1].apply;
      adapter.setOverlay(entityKey, (base: TEntity) => secondApply(firstApply(base)));
      syncWatcher();
      return;
    }
    const applyFns: Array<(entity: TEntity) => TEntity> = [];
    for (let i = 0; i < size; i += 1) {
      applyFns.push(slots[i].apply);
    }
    const apply = (base: TEntity): TEntity => {
      let acc = base;
      for (let j = 0; j < applyFns.length; j += 1) {
        acc = applyFns[j](acc);
      }
      return acc;
    };
    adapter.setOverlay(entityKey, apply);
    syncWatcher();
  }

  function dropEntity(entityKey: string): void {
    const entry = entities.get(entityKey);
    if (!entry) return;
    const slots = entry.slots;
    for (let i = 0; i < slots.length; i += 1) clearTimer(slots[i]);
    slots.length = 0;
    entry.awaitingSyncCount = 0;
    for (const queued of entry.queue) queued.resolve({ status: "superseded" });
    entry.queue.length = 0;
    entities.delete(entityKey);
    adapter.setOverlay(entityKey, null);
    syncWatcher();
  }

  function reconcileEntry(entry: EntityQueueState<TEntity>, entityKey: string): void {
    const base = adapter.getBase(entityKey);
    const epoch = adapter.getEpoch?.(entityKey);
    if (!base || !Object.is(epoch, entry.epoch)) {
      (reconcilePendingKeys ??= []).push(entityKey);
      (reconcilePendingDrop ??= []).push(true);
      return;
    }
    if (entry.awaitingSyncCount === 0) return;
    const slots = entry.slots;
    const len = slots.length;
    let writeIdx = 0;
    let changed = false;
    for (let i = 0; i < len; i += 1) {
      const slot = slots[i];
      if (slot.phase === "awaiting-sync" && (!slot.isSynced || slot.isSynced(base))) {
        clearTimer(slot);
        entry.awaitingSyncCount -= 1;
        changed = true;
      } else {
        if (writeIdx !== i) slots[writeIdx] = slot;
        writeIdx += 1;
      }
    }
    if (changed) {
      slots.length = writeIdx;
      (reconcilePendingKeys ??= []).push(entityKey);
      (reconcilePendingDrop ??= []).push(false);
    }
  }

  function resetReconcileBuffers(): void {
    reconcilePendingKeys = undefined;
    reconcilePendingDrop = undefined;
  }

  function reconcile(): void {
    if (entities.size === 0) return;
    const prevKeys = reconcilePendingKeys;
    const prevDrop = reconcilePendingDrop;
    resetReconcileBuffers();
    let pendingKeys: string[] | undefined;
    let pendingDrop: boolean[] | undefined;
    try {
      entities.forEach(reconcileEntry);
      pendingKeys = reconcilePendingKeys;
      pendingDrop = reconcilePendingDrop;
    } finally {
      reconcilePendingKeys = prevKeys;
      reconcilePendingDrop = prevDrop;
    }
    if (pendingKeys !== undefined && pendingDrop !== undefined) {
      for (let i = 0; i < pendingKeys.length; i += 1) {
        if (pendingDrop[i]) dropEntity(pendingKeys[i]);
        else publish(pendingKeys[i]);
      }
    }
  }

  function settleSuccess(
    entityKey: string,
    entry: EntityQueueState<TEntity>,
    slotKey: string,
    version: number,
    isSynced: ((base: TEntity) => boolean) | undefined,
  ): void {
    const idx = findSlotIndex(entry.slots, slotKey);
    if (idx === -1) return;
    const slot = entry.slots[idx];
    if (slot.version !== version) return;
    const base = adapter.getBase(entityKey);
    if (!base || !isSynced || isSynced(base)) {
      removeSlotAt(entry, idx);
      return;
    }
    if (slot.phase !== "awaiting-sync") {
      slot.phase = "awaiting-sync";
      entry.awaitingSyncCount += 1;
    }
    slot.isSynced = isSynced;
    clearTimer(slot);
    slot.timer = setTimeout(() => {
      const currentEntry = entities.get(entityKey);
      if (!currentEntry) return;
      const currentIdx = findSlotIndex(currentEntry.slots, slotKey);
      if (currentIdx === -1) return;
      const currentSlot = currentEntry.slots[currentIdx];
      if (currentSlot.version !== version) return;
      currentSlot.timer = undefined;
      removeSlotAt(currentEntry, currentIdx);
      publish(entityKey);
    }, syncTimeoutMs);
  }

  function settleFailure(entry: EntityQueueState<TEntity>, slotKey: string, version: number): void {
    const idx = findSlotIndex(entry.slots, slotKey);
    if (idx === -1) return;
    if (entry.slots[idx].version !== version) return;
    removeSlotAt(entry, idx);
  }

  function hasCurrentSlot(entry: EntityQueueState<TEntity>, item: QueuedWrite<TEntity>): boolean {
    const patchCount = item.patches.length;
    if (patchCount === 0) return true;
    const slots = entry.slots;
    for (let i = 0; i < patchCount; i += 1) {
      const idx = findSlotIndex(slots, item.patches[i].slot);
      if (idx !== -1 && slots[idx].version === item.versions[i]) return true;
    }
    return false;
  }

  function enqueue(entry: EntityQueueState<TEntity>, item: QueuedWrite<TEntity>): void {
    if (item.patches.length === 1 && !item.barrier) {
      const targetSlot = item.patches[0].slot;
      for (let i = entry.queue.length - 1; i >= 0; i -= 1) {
        const existing = entry.queue[i];
        if (
          existing.patches.length === 1 &&
          existing.patches[0].slot === targetSlot &&
          !existing.barrier
        ) {
          existing.resolve({ status: "superseded" });
          entry.queue[i] = item;
          return;
        }
        if (existing.barrier || existing.patches.some((patch) => patch.slot === targetSlot)) break;
      }
    }
    entry.queue.push(item);
  }

  async function runOne(
    entityKey: string,
    entry: EntityQueueState<TEntity>,
    item: QueuedWrite<TEntity>,
  ): Promise<void> {
    try {
      const result = await item.send();
      if (entities.get(entityKey) !== entry) {
        item.resolve({ status: "superseded" });
        return;
      }
      const current = hasCurrentSlot(entry, item);
      for (let i = 0; i < item.patches.length; i += 1) {
        const patch = item.patches[i];
        settleSuccess(entityKey, entry, patch.slot, item.versions[i], patch.isSynced);
      }
      publish(entityKey);
      item.resolve(current ? { status: "applied", result } : { status: "superseded" });
    } catch (error) {
      if (entities.get(entityKey) !== entry) {
        item.resolve({ status: "superseded" });
        return;
      }
      const current = hasCurrentSlot(entry, item);
      for (let i = 0; i < item.patches.length; i += 1) {
        settleFailure(entry, item.patches[i].slot, item.versions[i]);
      }
      publish(entityKey);
      if (current) item.reject(error);
      else item.resolve({ status: "superseded" });
    }
  }

  function startIfIdle(entityKey: string, entry: EntityQueueState<TEntity>): void {
    if (entry.running) return;
    entry.running = true;
    void (async () => {
      try {
        while (entities.get(entityKey) === entry && entry.queue.length > 0) {
          await runOne(entityKey, entry, entry.queue.shift()!);
        }
      } finally {
        entry.running = false;
        if (entities.get(entityKey) === entry) {
          if (entry.queue.length > 0) startIfIdle(entityKey, entry);
          else publish(entityKey);
        }
      }
    })();
  }

  return {
    write<TResult>(input: EntityWrite<TEntity, TResult>): Promise<EntityWriteOutcome<TResult>> {
      const epoch = adapter.getEpoch?.(input.entityKey);
      let entry = entities.get(input.entityKey);
      if (entry && !Object.is(entry.epoch, epoch)) {
        dropEntity(input.entityKey);
        entry = undefined;
      }
      if (!entry) {
        entry = { epoch, slots: [], awaitingSyncCount: 0, queue: [], running: false };
        entities.set(input.entityKey, entry);
      }

      const slots = entry.slots;
      const patchCount = input.patches.length;
      const versions: number[] = [];
      for (let i = 0; i < patchCount; i += 1) {
        const patch = input.patches[i];
        const version = ++nextVersion;
        const idx = findSlotIndex(slots, patch.slot);
        if (idx !== -1) {
          const existing = slots[idx];
          clearTimer(existing);
          if (existing.phase === "awaiting-sync") entry.awaitingSyncCount -= 1;
          existing.version = version;
          existing.apply = patch.apply;
          existing.phase = "pending";
          existing.isSynced = undefined;
          const last = slots.length - 1;
          if (idx !== last) {
            for (let j = idx; j < last; j += 1) {
              slots[j] = slots[j + 1];
            }
            slots[last] = existing;
          }
        } else {
          slots.push({
            slot: patch.slot,
            version,
            apply: patch.apply,
            phase: "pending",
          });
        }
        versions.push(version);
      }

      return new Promise<EntityWriteOutcome<TResult>>((resolve, reject) => {
        enqueue(entry, {
          patches: input.patches,
          versions,
          barrier: input.barrier === true,
          send: input.send,
          resolve: resolve as (outcome: EntityWriteOutcome<unknown>) => void,
          reject,
        });
        publish(input.entityKey);
        startIfIdle(input.entityKey, entry);
      });
    },

    clearEntity: dropEntity,

    clearPrefix(prefix: string): void {
      let toDrop: string[] | undefined;
      for (const entityKey of entities.keys()) {
        if (entityKey.startsWith(prefix)) (toDrop ??= []).push(entityKey);
      }
      if (toDrop !== undefined) {
        for (let i = 0; i < toDrop.length; i += 1) {
          dropEntity(toDrop[i]);
        }
      }
    },
  };
}
