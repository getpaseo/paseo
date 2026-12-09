import { randomUUID } from "node:crypto";
import type {
  SyncCollectionDelta,
  SyncCollectionDescriptor,
  SyncCollectionSnapshot,
  SyncCursor,
  SyncPageRequest,
  VersionedItem,
} from "@getpaseo/protocol/sync/descriptor";
import type { SyncBackend, SyncLiveFrame, SyncReadResult } from "./handler.js";
import {
  type CollectionRead,
  VersionedCollection,
  type VersionedValue,
} from "./versioned-collection.js";

/** A partition's complete current state, as the source of truth reports it. */
export interface CollectionSourceState<TItem, TMeta> {
  items: readonly TItem[];
  meta: TMeta;
}

export interface MemoryCollectionBackendOptions<TArgs, TItem, TMeta> {
  resource: SyncCollectionDescriptor<string, TArgs, TItem, TMeta>;
  /** Reads a partition from the source of truth. Called on first access and after `notifyChanged`. */
  read: (args: TArgs) => Promise<CollectionSourceState<TItem, TMeta>>;
  /** Registers for source changes; the backend calls `notifyChanged` for each one. */
  onChange?: (notify: (args: TArgs) => void) => () => void;
  /** Unsubscribed partitions kept for cheap `changes` catch-up. Default 128. */
  maxRetainedPartitions?: number;
  /** Removals remembered per partition before older cursors get a snapshot. Default 5,000. */
  maxTombstones?: number;
  /** A partition gained its first subscriber (`true`) or lost its last one (`false`). */
  onActiveChange?: (args: TArgs, active: boolean) => void;
  /** A source change could not be applied. */
  onError?: (error: unknown, args: TArgs) => void;
}

export type MemoryCollectionBackend<TArgs, TItem, TMeta> = SyncBackend<
  TArgs,
  SyncCollectionSnapshot<TItem, TMeta>,
  SyncCollectionDelta<TItem, TMeta>,
  SyncCollectionDelta<TItem, TMeta>,
  SyncPageRequest
> & {
  /** Applies a change the caller already knows, without reading the source. */
  upsert(args: TArgs, item: TItem): Promise<void>;
  remove(args: TArgs, id: string): Promise<void>;
  setMeta(args: TArgs, meta: TMeta): Promise<void>;
  replaceAll(args: TArgs, state: CollectionSourceState<TItem, TMeta>): Promise<void>;
  /**
   * The source changed for `args`. A subscribed partition re-reads once and publishes only what
   * changed; a retained one is marked stale with no I/O; an unknown one is ignored.
   */
  notifyChanged(args: TArgs): Promise<void>;
  /** Waits for any in-flight read or change already queued for `args` to finish publishing. */
  flush(args: TArgs): Promise<void>;
  /** Forgets a partition, now or when its last subscriber leaves. Its next epoch is new. */
  evict(args: TArgs): void;
  close(): void;
};

type Entry<TItem, TMeta> =
  | { kind: "item"; id: string; item: TItem }
  | { kind: "meta"; meta: TMeta };

interface Partition<TArgs, TItem, TMeta> {
  key: string;
  args: TArgs;
  epoch: string;
  // Items and metadata share one sequence, so a cursor covers both.
  entries: VersionedCollection<Entry<TItem, TMeta>>;
  subscribers: Set<(frame: SyncLiveFrame<SyncCollectionDelta<TItem, TMeta>>) => void>;
  loaded: boolean;
  /** The source changed while nobody subscribed; re-read before the next read. */
  dirty: boolean;
  evictWhenIdle: boolean;
  /** Serializes reads and changes so a slow read never overwrites a newer change. */
  queue: Promise<void>;
}

const META_ID = "meta";
const ITEM_PREFIX = "item:";
const DEFAULT_MAX_RETAINED_PARTITIONS = 128;

/**
 * A collection backend that keeps versioned partitions in memory over any source of truth.
 * Subscribed partitions stay current; unsubscribed ones are retained in a bounded LRU so a
 * returning client gets only the changes since its cursor.
 */
export function createMemoryCollectionBackend<TArgs, TItem, TMeta>(
  options: MemoryCollectionBackendOptions<TArgs, TItem, TMeta>,
): MemoryCollectionBackend<TArgs, TItem, TMeta> {
  type Part = Partition<TArgs, TItem, TMeta>;
  type Delta = SyncCollectionDelta<TItem, TMeta>;
  const { resource } = options;
  const maxRetained = options.maxRetainedPartitions ?? DEFAULT_MAX_RETAINED_PARTITIONS;
  const partitions = new Map<string, Part>();
  // Unsubscribed partitions, least recently used first.
  const retained = new Map<string, Part>();
  let closed = false;

  const itemEntry = (item: TItem): Entry<TItem, TMeta> => ({
    kind: "item",
    id: resource.itemId(item),
    item,
  });
  const entryId = (entry: Entry<TItem, TMeta>): string =>
    entry.kind === "meta" ? META_ID : `${ITEM_PREFIX}${entry.id}`;
  const entryFingerprint = (entry: Entry<TItem, TMeta>): string =>
    entry.kind === "meta" ? JSON.stringify(entry.meta) : JSON.stringify(entry.item);
  const isSameEntry = (previous: Entry<TItem, TMeta>, next: Entry<TItem, TMeta>): boolean => {
    if (previous === next) return true;
    if (previous.kind === "meta") return next.kind === "meta" && previous.meta === next.meta;
    return next.kind === "item" && previous.item === next.item;
  };

  const createPartition = (key: string, args: TArgs): Part => ({
    key,
    args,
    epoch: randomUUID(),
    entries: new VersionedCollection({
      getId: entryId,
      fingerprint: entryFingerprint,
      isSameValue: isSameEntry,
      maxTombstones: options.maxTombstones,
    }),
    subscribers: new Set(),
    loaded: false,
    dirty: false,
    evictWhenIdle: false,
    queue: Promise.resolve(),
  });

  const retain = (partition: Part): void => {
    retained.delete(partition.key);
    retained.set(partition.key, partition);
    while (retained.size > maxRetained) {
      const oldest = retained.keys().next().value;
      if (oldest === undefined) return;
      retained.delete(oldest);
      partitions.delete(oldest);
    }
  };

  const obtain = (args: TArgs): Part => {
    if (closed) throw new Error(`Synced collection '${resource.prefix}' is closed`);
    const key = resource.key(args);
    let partition = partitions.get(key);
    if (!partition) {
      partition = createPartition(key, args);
      partitions.set(key, partition);
    }
    if (partition.subscribers.size === 0) retain(partition);
    return partition;
  };

  const enqueue = <T>(partition: Part, task: () => T | Promise<T>): Promise<T> => {
    const result = partition.queue.then(task, task);
    partition.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const publish = (partition: Part, changes: CollectionRead<Entry<TItem, TMeta>>): void => {
    if (changes.values.length === 0 && changes.removals.length === 0) return;
    const frame = { epoch: partition.epoch, seq: changes.headSeq, event: toDelta(changes) };
    for (const emit of Array.from(partition.subscribers)) emit(frame);
  };

  const apply = (partition: Part, change: (entries: Part["entries"]) => void): void => {
    const before = partition.entries.headSeq;
    change(partition.entries);
    if (partition.subscribers.size > 0 && partition.entries.headSeq !== before) {
      publish(partition, partition.entries.readAfter(before));
    }
  };

  const replaceState = (
    entries: Part["entries"],
    state: CollectionSourceState<TItem, TMeta>,
  ): void => {
    const nextEntries: Entry<TItem, TMeta>[] = [];
    for (const item of state.items) {
      nextEntries.push({ kind: "item", id: resource.itemId(item), item });
    }
    nextEntries.push({ kind: "meta", meta: state.meta });
    entries.replaceAll(nextEntries);
  };

  const load = async (partition: Part): Promise<void> => {
    partition.dirty = false;
    let state: CollectionSourceState<TItem, TMeta>;
    try {
      state = await options.read(partition.args);
    } catch (error) {
      partition.dirty = true;
      throw error;
    }
    // Nobody holds a cursor in a new epoch, so the first load has nothing to publish.
    if (!partition.loaded) {
      partition.loaded = true;
      replaceState(partition.entries, state);
      return;
    }
    apply(partition, (entries) => replaceState(entries, state));
  };

  // Direct changes only touch partitions whose state is already in memory; anything else is
  // read from the source when it is next needed.
  const mutate = (args: TArgs, change: (entries: Part["entries"]) => void): Promise<void> => {
    const partition = partitions.get(resource.key(args));
    if (!partition || closed) return Promise.resolve();
    return enqueue(partition, () => {
      if (partition.loaded) apply(partition, change);
    });
  };

  const toDelta = (read: CollectionRead<Entry<TItem, TMeta>>): Delta => {
    const upserts: VersionedItem<TItem>[] = [];
    let meta: { value: TMeta } | undefined;
    for (const { seq, value } of read.values) {
      if (value.kind === "meta") meta = { value: value.meta };
      else upserts.push({ seq, value: value.item });
    }
    return {
      upserts,
      removals: read.removals.map(({ id, seq }) => ({
        id: id.slice(ITEM_PREFIX.length),
        seq,
      })),
      ...(meta ? { meta: meta.value } : {}),
    };
  };

  const toSnapshot = (
    values: readonly VersionedValue<Entry<TItem, TMeta>>[],
  ): SyncCollectionSnapshot<TItem, TMeta> => {
    const items: VersionedItem<TItem>[] = [];
    let meta: { value: TMeta } | undefined;
    for (const { seq, value } of values) {
      if (value.kind === "meta") meta = { value: value.meta };
      else items.push({ seq, value: value.item });
    }
    if (!meta) throw new Error(`Synced collection '${resource.prefix}' has no metadata`);
    return { items, meta: meta.value };
  };

  const readPartition = (
    partition: Part,
    cursor: SyncCursor | undefined,
  ): SyncReadResult<SyncCollectionSnapshot<TItem, TMeta>, Delta> => {
    const meta = { epoch: partition.epoch, headSeq: partition.entries.headSeq };
    if (!cursor || cursor.epoch !== partition.epoch) {
      return {
        mode: "snapshot",
        ...meta,
        reason: cursor ? "epoch_changed" : "no_cursor",
        snapshot: toSnapshot(partition.entries.readSnapshot().values),
      };
    }
    const changes = partition.entries.readAfter(cursor.afterSeq);
    if (changes.mode === "snapshot") {
      return {
        mode: "snapshot",
        ...meta,
        reason: "cursor_expired",
        snapshot: toSnapshot(changes.values),
      };
    }
    return { mode: "changes", ...meta, delta: toDelta(changes) };
  };

  const notifyChanged = (args: TArgs): Promise<void> => {
    const partition = partitions.get(resource.key(args));
    if (!partition || closed) return Promise.resolve();
    if (partition.subscribers.size === 0) {
      partition.dirty = true;
      return Promise.resolve();
    }
    return enqueue(partition, () => load(partition));
  };

  const unsubscribeSource =
    options.onChange?.((args) => {
      void notifyChanged(args).catch((error: unknown) => options.onError?.(error, args));
    }) ?? null;

  return {
    async read(args, cursor) {
      const partition = obtain(args);
      return enqueue(partition, async () => {
        while (!partition.loaded || partition.dirty) await load(partition);
        return readPartition(partition, cursor);
      });
    },
    subscribe(args, emit) {
      const partition = obtain(args);
      partition.subscribers.add(emit);
      if (partition.subscribers.size === 1) {
        retained.delete(partition.key);
        options.onActiveChange?.(partition.args, true);
      }
      return () => {
        if (!partition.subscribers.delete(emit) || partition.subscribers.size > 0) return;
        options.onActiveChange?.(partition.args, false);
        if (closed || partitions.get(partition.key) !== partition) return;
        if (partition.evictWhenIdle) partitions.delete(partition.key);
        else retain(partition);
      };
    },
    upsert: (args, item) => mutate(args, (entries) => entries.replace(itemEntry(item))),
    remove: (args, id) => mutate(args, (entries) => entries.remove(`${ITEM_PREFIX}${id}`)),
    setMeta: (args, meta) => mutate(args, (entries) => entries.replace({ kind: "meta", meta })),
    replaceAll: (args, state) => mutate(args, (entries) => replaceState(entries, state)),
    notifyChanged,
    flush(args) {
      const partition = partitions.get(resource.key(args));
      return partition ? partition.queue : Promise.resolve();
    },
    evict(args) {
      const key = resource.key(args);
      const partition = partitions.get(key);
      if (!partition) return;
      if (partition.subscribers.size > 0) {
        partition.evictWhenIdle = true;
        return;
      }
      partitions.delete(key);
      retained.delete(key);
    },
    close() {
      if (closed) return;
      closed = true;
      unsubscribeSource?.();
      partitions.clear();
      retained.clear();
    },
  };
}
