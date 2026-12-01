import type {
  SyncCollectionDescriptor,
  SyncCursor,
  SyncDescriptor,
  SyncPageRequest,
  SyncResponseMeta,
  SyncResponsePayload,
  SyncStreamDescriptor,
  SyncUpdatePayload,
} from "@getpaseo/protocol/sync/descriptor";
import type { OwnedSubscription } from "../connection/owned.js";
import { type CollectionState, createCollectionReducer } from "./collection-reducer.js";
import type { SyncReducer } from "./reducer.js";

export type SyncStatus = "loading" | "stale" | "ready" | "retrying" | "error";

export interface SyncSnapshot<TState> {
  /**
   * `loading`: no data yet. `stale`: data from a cache or an interrupted connection. `ready`:
   * current. `retrying`: a retry is in flight. `error`: the last attempt failed.
   */
  readonly status: SyncStatus;
  readonly data: TState | null;
  readonly hasOlder: boolean;
  readonly loadingOlder: boolean;
  readonly error: Error | null;
}

export interface SyncRequestOptions {
  requestId?: string;
  timeout?: number;
}

/**
 * One synced resource partition. Creating a store has no effect; the first `subscribe` opens the
 * host subscription and the last unsubscribe closes it. Stores for equal keys share one entry.
 */
export interface SyncStore<TState> {
  getSnapshot(): SyncSnapshot<TState>;
  subscribe(listener: () => void): () => void;
  /** Retries now after an error. */
  retry(): void;
  /** Loads the page before the oldest loaded entry, for resources that page backwards. */
  loadOlder(): Promise<void>;
  /** The current state, from the live subscription when it is ready, otherwise one request. */
  read(options?: SyncRequestOptions): Promise<TState>;
}

export interface SyncStoreOptions {
  /** Entries per page for streams that page. The host chooses when omitted. */
  pageSize?: number;
}

export interface SyncStreamStoreOptions<TSnapshot, TDelta, TLive, TState> extends SyncStoreOptions {
  reducer: SyncReducer<TSnapshot, TDelta, TLive, TState>;
}

/** What a cache keeps for a partition between subscriptions and across restarts. */
export interface PersistedSyncState<TState> {
  cursor: SyncCursor;
  state: TState;
  hasOlder: boolean;
  startSeq?: number;
}

/** Stores state between subscriptions. Loads may be synchronous so cached data shows at once. */
export interface SyncPersistence<TState = unknown> {
  load(key: string): PersistedSyncState<TState> | null | Promise<PersistedSyncState<TState> | null>;
  save(key: string, value: PersistedSyncState<TState>): void | Promise<void>;
  delete(key: string): void | Promise<void>;
}

export interface SyncBackoff {
  initialMs: number;
  maxMs: number;
}

/** A request message the host answers with `<prefix>.sync.response`. */
export interface SyncRequestMessage {
  type: string;
  args: unknown;
  subscribe?: Record<string, never>;
  sync?: SyncCursor;
  page?: SyncPageRequest;
}

export type SyncResponse = SyncResponsePayload<unknown, unknown>;
type SubscribedResponse = SyncResponse & { subscriptionId: string };

/** The connection a registry runs on. */
export interface SyncHost {
  request(
    message: SyncRequestMessage,
    responseType: string,
    options?: SyncRequestOptions,
  ): Promise<SyncResponse>;
  observe<T extends { subscriptionId: string }>(
    request: (accept: (value: T) => void) => Promise<T>,
  ): OwnedSubscription<T>;
}

export interface SyncedStoreRegistryOptions {
  host: SyncHost;
  /** Defaults to an in-memory cache of the 64 most recently saved partitions. */
  persistence?: SyncPersistence;
  backoff?: Partial<SyncBackoff>;
}

/** The host answered the request with an error. Retrying without a change will not help. */
export class SyncRpcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncRpcError";
  }
}

type AnyReducer = SyncReducer<unknown, unknown, unknown, unknown>;

/** What a partition holds once it has data. */
interface SyncView {
  cursor: SyncCursor;
  state: unknown;
  hasOlder: boolean;
  startSeq?: number;
}

interface Partition {
  key: string;
  resource: SyncDescriptor;
  args: unknown;
  reducer: AnyReducer;
  pageSize?: number;
}

interface Entry extends Partition {
  listeners: Set<() => void>;
  snapshot: SyncSnapshot<unknown>;
  view: SyncView | null;
  sub: OwnedSubscription<SubscribedResponse> | null;
  unobserve: (() => void) | null;
  /** Live frames held while a catch-up read runs; `null` when none runs. */
  pending: SyncUpdatePayload<unknown>[] | null;
  /** Bumped on disconnect and teardown so late results of older reads are dropped. */
  generation: number;
  backoffMs: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
}

const DEFAULT_BACKOFF: SyncBackoff = { initialMs: 1_000, maxMs: 30_000 };
const DEFAULT_CACHE_ENTRIES = 64;
const LOADING: SyncSnapshot<never> = Object.freeze({
  status: "loading",
  data: null,
  hasOlder: false,
  loadingOlder: false,
  error: null,
});

/**
 * Keeps synced resources current over one daemon connection: one host subscription per partition,
 * cursor catch-up after reconnects and gaps, backoff after failures and a cache between uses.
 */
export class SyncedStoreRegistry {
  private readonly host: SyncHost;
  private readonly persistence: SyncPersistence;
  private readonly backoff: SyncBackoff;
  private readonly entries = new Map<string, Entry>();
  private readonly collectionReducers = new WeakMap<SyncDescriptor, AnyReducer>();

  constructor(options: SyncedStoreRegistryOptions) {
    this.host = options.host;
    this.persistence = options.persistence ?? createMemorySyncPersistence(DEFAULT_CACHE_ENTRIES);
    this.backoff = { ...DEFAULT_BACKOFF, ...options.backoff };
  }

  store<TArgs, TItem, TMeta>(
    resource: SyncCollectionDescriptor<string, TArgs, TItem, TMeta>,
    args: TArgs,
    options?: SyncStoreOptions,
  ): SyncStore<CollectionState<TItem, TMeta>>;
  store<TArgs, TSnapshot, TDelta, TLive, TState>(
    resource: SyncStreamDescriptor<string, TArgs, TSnapshot, TDelta, TLive, SyncPageRequest>,
    args: TArgs,
    options: SyncStreamStoreOptions<TSnapshot, TDelta, TLive, TState>,
  ): SyncStore<TState>;
  store(
    resource: SyncDescriptor,
    args: unknown,
    options: SyncStoreOptions & { reducer?: AnyReducer } = {},
  ): SyncStore<unknown> {
    return this.open(resource, args, options);
  }

  /** The current state of a partition, without keeping a subscription. */
  read<TArgs, TItem, TMeta>(
    resource: SyncCollectionDescriptor<string, TArgs, TItem, TMeta>,
    args: TArgs,
    options?: SyncStoreOptions & SyncRequestOptions,
  ): Promise<CollectionState<TItem, TMeta>>;
  read<TArgs, TSnapshot, TDelta, TLive, TState>(
    resource: SyncStreamDescriptor<string, TArgs, TSnapshot, TDelta, TLive, SyncPageRequest>,
    args: TArgs,
    options: SyncStreamStoreOptions<TSnapshot, TDelta, TLive, TState> & SyncRequestOptions,
  ): Promise<TState>;
  read(
    resource: SyncDescriptor,
    args: unknown,
    options: SyncStoreOptions & SyncRequestOptions & { reducer?: AnyReducer } = {},
  ): Promise<unknown> {
    const { requestId, timeout, ...storeOptions } = options;
    return this.open(resource, args, storeOptions).read({
      ...(requestId !== undefined ? { requestId } : {}),
      ...(timeout !== undefined ? { timeout } : {}),
    });
  }

  private open(
    resource: SyncDescriptor,
    args: unknown,
    options: SyncStoreOptions & { reducer?: AnyReducer },
  ): SyncStore<unknown> {
    const partition: Partition = {
      key: JSON.stringify([resource.prefix, (resource.key as (args: unknown) => string)(args)]),
      resource,
      args,
      reducer: options.reducer ?? this.collectionReducer(resource),
      ...(options.pageSize !== undefined ? { pageSize: options.pageSize } : {}),
    };
    return {
      getSnapshot: () => this.entries.get(partition.key)?.snapshot ?? LOADING,
      subscribe: (listener) => this.subscribe(partition, listener),
      retry: () => {
        const entry = this.entries.get(partition.key);
        if (entry) this.retry(entry);
      },
      loadOlder: () => {
        const entry = this.entries.get(partition.key);
        return entry ? this.loadOlder(entry) : Promise.resolve();
      },
      read: (requestOptions) => this.readPartition(partition, requestOptions),
    };
  }

  /** The connection dropped: data is now stale until the subscriptions are restored. */
  disconnected(): void {
    for (const entry of this.entries.values()) {
      entry.generation += 1;
      entry.pending = null;
      this.clearRetry(entry);
      if (entry.snapshot.status === "error" && !entry.sub) continue;
      this.setSnapshot(entry, { status: entry.view ? "stale" : "loading", loadingOlder: false });
    }
  }

  /** The connection is back. Subscriptions restore themselves; failed entries start again. */
  connected(): void {
    for (const entry of this.entries.values()) {
      entry.backoffMs = this.backoff.initialMs;
      if (entry.sub) continue;
      this.clearRetry(entry);
      this.setSnapshot(entry, { status: "retrying", error: null });
      this.start(entry);
    }
  }

  /** Drops every subscription and cached entry, for a client that is closing. */
  clear(): void {
    for (const entry of Array.from(this.entries.values())) this.teardown(entry);
  }

  private collectionReducer(resource: SyncDescriptor): AnyReducer {
    if (resource.kind !== "collection") {
      throw new Error(`Synced stream '${resource.prefix}' needs a reducer`);
    }
    let reducer = this.collectionReducers.get(resource);
    if (!reducer) {
      reducer = createCollectionReducer(resource) as unknown as AnyReducer;
      this.collectionReducers.set(resource, reducer);
    }
    return reducer;
  }

  private subscribe(partition: Partition, listener: () => void): () => void {
    let entry = this.entries.get(partition.key);
    if (entry && entry.reducer !== partition.reducer) {
      throw new Error(`Synced resource '${partition.key}' is already open with another reducer`);
    }
    const created = !entry;
    if (!entry) {
      entry = this.createEntry(partition);
      this.entries.set(partition.key, entry);
    }
    const subscribed = entry;
    subscribed.listeners.add(listener);
    // Starting needs a listener, so the entry starts only once this one is in.
    if (created) this.hydrateAndStart(subscribed);
    return () => {
      if (!subscribed.listeners.delete(listener) || subscribed.listeners.size > 0) return;
      this.teardown(subscribed);
    };
  }

  private createEntry(partition: Partition): Entry {
    return {
      ...partition,
      listeners: new Set(),
      snapshot: LOADING,
      view: null,
      sub: null,
      unobserve: null,
      pending: null,
      generation: 0,
      backoffMs: this.backoff.initialMs,
      retryTimer: null,
    };
  }

  private hydrateAndStart(entry: Entry): void {
    const generation = entry.generation;
    const loaded = this.persistence.load(entry.key);
    if (!(loaded instanceof Promise)) {
      this.hydrate(entry, loaded);
      this.start(entry);
      return;
    }
    void loaded
      .catch(() => null)
      .then((value) => {
        if (generation !== entry.generation || this.entries.get(entry.key) !== entry) return;
        if (!entry.view) this.hydrate(entry, value);
        this.start(entry);
        return undefined;
      });
  }

  private hydrate(entry: Entry, persisted: PersistedSyncState<unknown> | null): void {
    if (!persisted) return;
    entry.view = { ...persisted };
    this.setSnapshot(entry, {
      status: "stale",
      data: persisted.state,
      hasOlder: persisted.hasOlder,
    });
  }

  private start(entry: Entry): void {
    if (entry.sub || entry.listeners.size === 0) return;
    const sub = this.host.observe<SubscribedResponse>(async (accept) => {
      const payload = await this.request(entry, entry.view, { subscribe: true });
      if (!payload.subscriptionId) {
        throw new Error(`Host omitted subscriptionId for ${entry.resource.responseType}`);
      }
      const subscribed = payload as SubscribedResponse;
      accept(subscribed);
      return subscribed;
    });
    entry.sub = sub;
    entry.unobserve = sub.subscribe({
      snapshot: (payload) => {
        if (entry.sub === sub) this.receiveResponse(entry, payload);
      },
      update: (message) => {
        if (entry.sub !== sub || message.type !== entry.resource.updateType) return;
        this.receiveFrame(entry, message.payload as SyncUpdatePayload<unknown>);
      },
      error: (error) => {
        if (entry.sub === sub) this.fail(entry, error);
      },
    });
  }

  private receiveResponse(entry: Entry, payload: SyncResponse): void {
    let view: SyncView;
    try {
      view = fold(entry, entry.view, payload);
    } catch (error) {
      this.fail(entry, error);
      return;
    }
    entry.backoffMs = this.backoff.initialMs;
    this.commit(entry, view, { status: payload.sync?.hasNewer ? "stale" : "ready", error: null });
    if (payload.sync?.hasNewer) void this.catchUp(entry);
  }

  private receiveFrame(entry: Entry, frame: SyncUpdatePayload<unknown>): void {
    if (entry.pending) {
      entry.pending.push(frame);
      return;
    }
    const view = entry.view;
    if (!view) return;
    const { cursor } = view;
    if (frame.epoch === cursor.epoch && frame.seq <= cursor.afterSeq) return;
    if (frame.epoch !== cursor.epoch || frame.prevSeq > cursor.afterSeq) {
      entry.pending = [frame];
      void this.catchUp(entry);
      return;
    }
    this.commit(
      entry,
      {
        ...view,
        cursor: { epoch: cursor.epoch, afterSeq: frame.seq },
        state: entry.reducer.applyLive(view.state, frame.event, frame),
      },
      {},
    );
  }

  /** Reads `after` pages until the host has nothing newer, then replays held live frames. */
  private async catchUp(entry: Entry): Promise<void> {
    entry.pending ??= [];
    const generation = entry.generation;
    try {
      let view = entry.view;
      let payload: SyncResponse;
      do {
        payload = await this.request(entry, view, {});
        if (generation !== entry.generation) return;
        view = fold(entry, view, payload);
        this.commit(entry, view, {});
      } while (payload.sync?.hasNewer);
      const held = entry.pending ?? [];
      entry.pending = null;
      this.setSnapshot(entry, { status: "ready", error: null });
      for (const frame of held) {
        if (frame.epoch === view.cursor.epoch) this.receiveFrame(entry, frame);
      }
    } catch (error) {
      if (generation === entry.generation) this.fail(entry, error);
    }
  }

  private async loadOlder(entry: Entry): Promise<void> {
    const view = entry.view;
    const applyOlderPage = entry.reducer.applyOlderPage;
    if (!view || !applyOlderPage || !view.hasOlder || view.startSeq === undefined) return;
    if (entry.snapshot.loadingOlder) return;
    const generation = entry.generation;
    this.setSnapshot(entry, { loadingOlder: true });
    try {
      const payload = await this.request(entry, null, {
        page: {
          direction: "before",
          cursor: view.startSeq,
          ...(entry.pageSize !== undefined ? { limit: entry.pageSize } : {}),
        },
      });
      if (generation !== entry.generation) return;
      const current = entry.view;
      const meta = requireMeta(entry, payload);
      if (!current || meta.epoch !== current.cursor.epoch || payload.snapshot === undefined) {
        // The history was replaced while the page was in flight; catch up instead.
        this.setSnapshot(entry, { loadingOlder: false });
        if (current) void this.catchUp(entry);
        return;
      }
      this.commit(
        entry,
        {
          ...current,
          state: applyOlderPage(current.state, payload.snapshot, meta),
          hasOlder: meta.hasOlder ?? false,
          ...(meta.startSeq !== undefined ? { startSeq: meta.startSeq } : {}),
        },
        { loadingOlder: false },
      );
    } catch (error) {
      if (generation === entry.generation) this.setSnapshot(entry, { loadingOlder: false });
      throw error;
    }
  }

  private async readPartition(
    partition: Partition,
    options?: SyncRequestOptions,
  ): Promise<unknown> {
    const active = this.entries.get(partition.key);
    if (active?.snapshot.status === "ready" && active.view) return active.view.state;
    let view: SyncView | null = (await this.persistence.load(partition.key)) ?? null;
    let payload: SyncResponse;
    do {
      payload = await this.request(partition, view, {}, options);
      view = fold(partition, view, payload);
    } while (payload.sync?.hasNewer);
    await this.persistence.save(partition.key, view);
    return view.state;
  }

  private retry(entry: Entry): void {
    if (entry.sub) return;
    this.clearRetry(entry);
    this.setSnapshot(entry, { status: "retrying", error: null });
    this.start(entry);
  }

  private fail(entry: Entry, error: unknown): void {
    const sub = entry.sub;
    entry.sub = null;
    entry.unobserve?.();
    entry.unobserve = null;
    entry.pending = null;
    entry.generation += 1;
    void sub?.release().catch(() => undefined);
    const failure = error instanceof Error ? error : new Error(String(error));
    this.setSnapshot(entry, { status: "error", error: failure, loadingOlder: false });
    if (error instanceof SyncRpcError) {
      // The host refused this partition; whatever was cached no longer describes it.
      entry.view = null;
      void Promise.resolve(this.persistence.delete(entry.key)).catch(() => undefined);
      return;
    }
    const delay = entry.backoffMs;
    entry.backoffMs = Math.min(entry.backoffMs * 2, this.backoff.maxMs);
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = null;
      this.retry(entry);
    }, delay);
  }

  private teardown(entry: Entry): void {
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    entry.generation += 1;
    entry.listeners.clear();
    entry.pending = null;
    this.clearRetry(entry);
    entry.unobserve?.();
    entry.unobserve = null;
    const sub = entry.sub;
    entry.sub = null;
    void sub?.release().catch(() => undefined);
  }

  private clearRetry(entry: Entry): void {
    if (entry.retryTimer) clearTimeout(entry.retryTimer);
    entry.retryTimer = null;
  }

  private request(
    partition: Partition,
    view: SyncView | null,
    options: { subscribe?: boolean; page?: SyncPageRequest },
    requestOptions?: SyncRequestOptions,
  ): Promise<SyncResponse> {
    const page = options.page ?? defaultPage(partition, view);
    const message: SyncRequestMessage = {
      type: partition.resource.requestType,
      args: partition.args,
      ...(options.subscribe ? { subscribe: {} } : {}),
      ...(view ? { sync: view.cursor } : {}),
      ...(page ? { page } : {}),
    };
    return this.host
      .request(message, partition.resource.responseType, requestOptions)
      .then((payload) => {
        if (payload.error) throw new SyncRpcError(payload.error);
        return payload;
      });
  }

  /** Applies a new view, saves it and tells listeners. */
  private commit(entry: Entry, view: SyncView, patch: Partial<SyncSnapshot<unknown>>): void {
    entry.view = view;
    this.setSnapshot(entry, { ...patch, data: view.state, hasOlder: view.hasOlder });
    void Promise.resolve(this.persistence.save(entry.key, view)).catch(() => undefined);
  }

  private setSnapshot(entry: Entry, patch: Partial<SyncSnapshot<unknown>>): void {
    const next = { ...entry.snapshot, ...patch };
    const current = entry.snapshot;
    if (
      next.status === current.status &&
      next.data === current.data &&
      next.hasOlder === current.hasOlder &&
      next.loadingOlder === current.loadingOlder &&
      next.error === current.error
    ) {
      return;
    }
    entry.snapshot = next;
    for (const listener of Array.from(entry.listeners)) {
      if (entry.listeners.has(listener)) listener();
    }
  }
}

/** Folds one response into a view. A `changes` response always extends the view it was asked for. */
function fold(partition: Partition, view: SyncView | null, payload: SyncResponse): SyncView {
  const meta = requireMeta(partition, payload);
  const cursor = { epoch: meta.epoch, afterSeq: meta.headSeq };
  if (meta.mode === "snapshot") {
    if (payload.snapshot === undefined) {
      throw new Error(`Missing snapshot in ${partition.resource.responseType}`);
    }
    return {
      cursor,
      state: partition.reducer.applySnapshot(payload.snapshot, meta),
      hasOlder: meta.hasOlder ?? false,
      ...(meta.startSeq !== undefined ? { startSeq: meta.startSeq } : {}),
    };
  }
  if (!view || payload.delta === undefined) {
    throw new Error(`Unexpected changes in ${partition.resource.responseType}`);
  }
  return { ...view, cursor, state: partition.reducer.applyDelta(view.state, payload.delta, meta) };
}

function requireMeta(partition: Partition, payload: SyncResponse): SyncResponseMeta {
  if (!payload.sync) throw new Error(`Missing sync metadata in ${partition.resource.responseType}`);
  return payload.sync;
}

function defaultPage(partition: Partition, view: SyncView | null): SyncPageRequest | undefined {
  if (partition.resource.kind !== "stream") return undefined;
  const limit = partition.pageSize !== undefined ? { limit: partition.pageSize } : {};
  if (view) return { direction: "after", cursor: view.cursor.afterSeq, ...limit };
  // Without a page size the host picks how much of the tail to send.
  return partition.pageSize !== undefined ? { direction: "tail", ...limit } : undefined;
}

/** Keeps the most recently saved partitions in memory. */
export function createMemorySyncPersistence<TState = unknown>(
  maxEntries: number,
): SyncPersistence<TState> {
  const saved = new Map<string, PersistedSyncState<TState>>();
  return {
    load: (key) => saved.get(key) ?? null,
    save: (key, value) => {
      saved.delete(key);
      saved.set(key, value);
      while (saved.size > maxEntries) {
        const oldest = saved.keys().next().value;
        if (oldest === undefined) return;
        saved.delete(oldest);
      }
    },
    delete: (key) => {
      saved.delete(key);
    },
  };
}
