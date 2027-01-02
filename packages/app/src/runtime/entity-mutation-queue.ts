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
  slots: Map<string, SlotState<TEntity>>;
  queue: Array<QueuedWrite<TEntity> | undefined>;
  queueHead: number;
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

  function clearTimer(slot: SlotState<TEntity> | undefined): void {
    if (slot?.timer !== undefined) {
      clearTimeout(slot.timer);
      slot.timer = undefined;
    }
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
    if (!entry || entry.slots.size === 0) {
      adapter.setOverlay(entityKey, null);
      if (entry && !entry.running && entry.queueHead >= entry.queue.length)
        entities.delete(entityKey);
      syncWatcher();
      return;
    }
    const ordered = Array.from(entry.slots.values()).sort((a, b) => a.version - b.version);
    const apply = (base: TEntity) => ordered.reduce((acc, slot) => slot.apply(acc), base);
    adapter.setOverlay(entityKey, apply);
    syncWatcher();
  }

  function dropEntity(entityKey: string): void {
    const entry = entities.get(entityKey);
    if (!entry) return;
    for (const slot of entry.slots.values()) clearTimer(slot);
    entry.slots.clear();
    for (let i = entry.queueHead; i < entry.queue.length; i += 1) {
      entry.queue[i]!.resolve({ status: "superseded" });
    }
    entry.queue.length = 0;
    entry.queueHead = 0;
    entities.delete(entityKey);
    adapter.setOverlay(entityKey, null);
    syncWatcher();
  }

  function reconcile(): void {
    for (const [entityKey, entry] of Array.from(entities.entries())) {
      const base = adapter.getBase(entityKey);
      const epoch = adapter.getEpoch?.(entityKey);
      if (!base || !Object.is(epoch, entry.epoch)) {
        dropEntity(entityKey);
        continue;
      }
      let changed = false;
      for (const [slotKey, slot] of Array.from(entry.slots.entries())) {
        if (slot.phase !== "awaiting-sync") continue;
        if (slot.isSynced && !slot.isSynced(base)) continue;
        clearTimer(slot);
        entry.slots.delete(slotKey);
        changed = true;
      }
      if (changed) publish(entityKey);
    }
  }

  function settleSuccess(
    entityKey: string,
    entry: EntityQueueState<TEntity>,
    slotKey: string,
    version: number,
    isSynced: ((base: TEntity) => boolean) | undefined,
  ): void {
    const slot = entry.slots.get(slotKey);
    if (!slot || slot.version !== version) return;
    const base = adapter.getBase(entityKey);
    if (!base || !isSynced || isSynced(base)) {
      clearTimer(slot);
      entry.slots.delete(slotKey);
      return;
    }
    slot.phase = "awaiting-sync";
    slot.isSynced = isSynced;
    clearTimer(slot);
    slot.timer = setTimeout(() => {
      const currentEntry = entities.get(entityKey);
      const currentSlot = currentEntry?.slots.get(slotKey);
      if (!currentEntry || !currentSlot || currentSlot.version !== version) return;
      currentSlot.timer = undefined;
      currentEntry.slots.delete(slotKey);
      publish(entityKey);
    }, syncTimeoutMs);
  }

  function settleFailure(entry: EntityQueueState<TEntity>, slotKey: string, version: number): void {
    const slot = entry.slots.get(slotKey);
    if (!slot || slot.version !== version) return;
    clearTimer(slot);
    entry.slots.delete(slotKey);
  }

  function hasCurrentSlot(entry: EntityQueueState<TEntity>, item: QueuedWrite<TEntity>): boolean {
    if (item.patches.length === 0) return true;
    return item.patches.some(
      (patch, index) => entry.slots.get(patch.slot)?.version === item.versions[index],
    );
  }

  function enqueue(entry: EntityQueueState<TEntity>, item: QueuedWrite<TEntity>): void {
    if (item.patches.length === 1 && !item.barrier) {
      const targetSlot = item.patches[0].slot;
      for (let i = entry.queue.length - 1; i >= entry.queueHead; i -= 1) {
        const existing = entry.queue[i]!;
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

  function dequeue(entry: EntityQueueState<TEntity>): QueuedWrite<TEntity> {
    const item = entry.queue[entry.queueHead]!;
    // Clear the slot reference so settled writes can be GC'd before compaction.
    entry.queue[entry.queueHead] = undefined;
    entry.queueHead += 1;
    if (entry.queueHead === entry.queue.length) {
      entry.queue.length = 0;
      entry.queueHead = 0;
    } else if (entry.queueHead >= 64 && entry.queueHead * 2 >= entry.queue.length) {
      const remaining = entry.queue.length - entry.queueHead;
      entry.queue.copyWithin(0, entry.queueHead);
      entry.queue.length = remaining;
      entry.queueHead = 0;
    }
    return item;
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
        while (entities.get(entityKey) === entry && entry.queueHead < entry.queue.length) {
          await runOne(entityKey, entry, dequeue(entry));
        }
      } finally {
        entry.running = false;
        if (entities.get(entityKey) === entry) {
          if (entry.queueHead < entry.queue.length) startIfIdle(entityKey, entry);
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
        entry = { epoch, slots: new Map(), queue: [], queueHead: 0, running: false };
        entities.set(input.entityKey, entry);
      }

      const versions = input.patches.map((patch) => {
        const version = ++nextVersion;
        clearTimer(entry.slots.get(patch.slot));
        entry.slots.set(patch.slot, { version, apply: patch.apply, phase: "pending" });
        return version;
      });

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
      for (const entityKey of Array.from(entities.keys())) {
        if (entityKey.startsWith(prefix)) dropEntity(entityKey);
      }
    },
  };
}
