import { isSyncErrorCode, type SyncErrorCode } from "@getpaseo/protocol/sync/descriptor";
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
   * current. `retrying`: the last attempt failed and another is scheduled or in flight; `data` is
   * what was there before. `error`: the host refused the partition, so nothing is kept, and it is
   * asked again only on `retry()` or a new connection.
   */
  readonly status: SyncStatus;
  readonly data: TState | null;
  readonly hasOlder: boolean;
  readonly loadingOlder: boolean;
  /** The last failure, until the host next answers. */
  readonly error: Error | null;
  /** Keys of active optimistic overlays on this partition. */
  readonly pending: ReadonlySet<string>;
}

/**
 * An uncommitted local transform layered over authoritative server state. Never mutates or
 * persists the underlying synced view.
 */
export interface SyncOptimisticOverlay<TState> {
  /** Transforms the current projected state (authoritative plus earlier overlays). */
  apply: (state: TState | null) => TState | null;
  /** Optional key exposed in `snapshot.pending` while this overlay is active. */
  key?: string;
  /** Returns true once authoritative server state reflects this change. */
  settled?: (authoritative: TState) => boolean;
}

export interface SyncOptimisticHandle {
  /** The host accepted the mutation. Drops once authoritative state catches up. */
  commit(): void;
  /** The mutation failed or was refused. Removes the overlay immediately. */
  rollback(): void;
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
  /** Layers an uncommitted local change over authoritative state until committed or rolled back. */
  optimistic(overlay: SyncOptimisticOverlay<TState>): SyncOptimisticHandle;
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
  /**
   * Whether the host gives a refusal a `code`.
   * COMPAT(syncErrorCodes): added in v0.23.0, remove after 2027-06-26 with `isSubscribeRefusal`.
   */
  namesRefusals(): boolean;
}

export interface SyncedStoreRegistryOptions {
  host: SyncHost;
  /** Defaults to an in-memory cache of the 64 most recently saved partitions. */
  persistence?: SyncPersistence;
  backoff?: Partial<SyncBackoff>;
}

/** The host answered with an error. With a `code` it refuses the partition; without, retry. */
export class SyncRpcError extends Error {
  constructor(
    message: string,
    public readonly code?: SyncErrorCode,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "SyncRpcError";
  }
}

/** The reducer could not apply the host's changes to the view held. Only a new snapshot can. */
class UnfoldableViewError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "UnfoldableViewError";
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

interface ActiveOverlay {
  apply: (state: unknown) => unknown;
  key?: string;
  settled?: (authoritative: unknown) => boolean;
  committed: boolean;
  /** Monotonic `entry.syncRequestSeq` when `commit()` ran; reconciled once a later request lands. */
  committedAtSeq?: number;
}

interface OverlayBucket {
  items: ActiveOverlay[];
  /** Cached snapshot for `getSnapshot()` while no subscription entry is mounted. */
  unsubscribed: SyncSnapshot<unknown> | null;
}

interface Entry extends Partition {
  listeners: Set<() => void>;
  snapshot: SyncSnapshot<unknown>;
  view: SyncView | null;
  /** The view builds on a saved copy: no snapshot has replaced it and no bad fold discarded it. */
  hydrated: boolean;
  sub: OwnedSubscription<SubscribedResponse> | null;
  unobserve: (() => void) | null;
  /**
   * Frames queued while out of sync. `null` is exactly "no frames queued"
   * (frames apply live); the hold is allocated only on admission of a frame
   * and holds queued frames alone, never a claim on the catch-up loop.
   * Flight ownership is separate (`catchUpInFlight`).
   */
  pending: PendingHoldQueue | null;
  /** The single in-flight catch-up for this entry, when one runs. */
  catchUpInFlight: { refresh: boolean; resetEpoch: boolean } | null;
  /** Bumped on disconnect and teardown so late results of older reads are dropped. */
  generation: number;
  /** Monotonic counter incremented before every sync request sent for this entry. */
  syncRequestSeq: number;
  backoffMs: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
}

const DEFAULT_BACKOFF: SyncBackoff = { initialMs: 1_000, maxMs: 30_000 };
/** Catch-up passes that may end with the same stuck head frame before dropping only that frame. */
const MAX_CATCH_UP_STUCK_HEAD_PASSES = 2;
const DEFAULT_CACHE_ENTRIES = 64;

/**
 * Bounds on frames held in `entry.pending` during one catch-up. A catch-up page can take the
 * host's 60s RPC timeout and page repeatedly, so a busy daemon could otherwise grow the hold
 * without limit. Exceeding either budget fails the entry into the normal backoff resubscribe,
 * which re-syncs from the cursor. 1024 frames is 8x the 128-frame bootstrap buffer in
 * `connection/owned.ts` (a far shorter window); 4 MiB stays well under one 32 MiB relay frame.
 */
export const MAX_PENDING_FRAMES = 1024;
export const MAX_PENDING_BYTES = 4 * 1024 * 1024;
const pendingEncoder = new TextEncoder();

/**
 * The pending hold: queued frames alone, allocated only when a frame is
 * admitted. This class is the one place that keeps the frame list and its
 * serialized byte total in sync; the per-frame byte size is computed once
 * at admission and stored beside the frame, so dropping the head subtracts
 * the stored size instead of re-serializing it.
 */
class PendingHoldQueue {
  private held: { frame: SyncUpdatePayload<unknown>; bytes: number }[] = [];
  private totalBytes = 0;

  /** Retains `frame` unless either budget would be exceeded; returns false on breach (caller fails the entry). */
  admit(frame: SyncUpdatePayload<unknown>): boolean {
    // Retained size of one held frame: UTF-8 bytes of its JSON form, as measured in daemon-client-core.
    const bytes = pendingEncoder.encode(JSON.stringify(frame)).byteLength;
    if (this.held.length >= MAX_PENDING_FRAMES || this.totalBytes + bytes > MAX_PENDING_BYTES) {
      return false;
    }
    this.held.push({ frame, bytes });
    this.totalBytes += bytes;
    return true;
  }

  /**
   * Removes the head frame, subtracting its stored bytes. The one head-removal
   * operation, for frames consumed or proven obsolete during replay and for a
   * stuck head dropped by catch-up alike.
   */
  consumeHead(): void {
    const head = this.held.shift();
    if (!head) return;
    this.totalBytes -= head.bytes;
  }

  /** The head frame without removing it, or null when empty. */
  peekHead(): SyncUpdatePayload<unknown> | null {
    return this.held[0]?.frame ?? null;
  }

  get isEmpty(): boolean {
    return this.held.length === 0;
  }
}

function pendingHoldError(): Error {
  return new Error(
    `Sync pending hold exceeded ${MAX_PENDING_FRAMES} frames or ${MAX_PENDING_BYTES} bytes during catch-up`,
  );
}
const NO_PENDING: ReadonlySet<string> = Object.freeze(new Set<string>());
const LOADING: SyncSnapshot<never> = Object.freeze({
  status: "loading",
  data: null,
  hasOlder: false,
  loadingOlder: false,
  error: null,
  pending: NO_PENDING,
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
  private readonly overlays = new Map<string, OverlayBucket>();
  private readonly collectionReducers = new WeakMap<SyncDescriptor, AnyReducer>();

  constructor(options: SyncedStoreRegistryOptions) {
    this.host = options.host;
    this.persistence = guardPersistence(
      options.persistence ?? createMemorySyncPersistence(DEFAULT_CACHE_ENTRIES),
    );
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
  store<TState>(
    resource: SyncDescriptor,
    args: unknown,
    options: SyncStoreOptions & { reducer?: AnyReducer } = {},
  ): SyncStore<TState> {
    return this.open<TState>(resource, args, options);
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

  private open<TState = unknown>(
    resource: SyncDescriptor,
    args: unknown,
    options: SyncStoreOptions & { reducer?: AnyReducer },
  ): SyncStore<TState> {
    const partition: Partition = {
      key: JSON.stringify([resource.prefix, (resource.key as (args: unknown) => string)(args)]),
      resource,
      args,
      reducer: options.reducer ?? this.collectionReducer(resource),
      ...(options.pageSize !== undefined ? { pageSize: options.pageSize } : {}),
    };
    return {
      getSnapshot: () => this.snapshotOf(partition.key) as SyncSnapshot<TState>,
      subscribe: (listener) => this.subscribe(partition, listener),
      retry: () => {
        const entry = this.entries.get(partition.key);
        if (entry) this.retry(entry);
      },
      loadOlder: () => {
        const entry = this.entries.get(partition.key);
        return entry ? this.loadOlder(entry) : Promise.resolve();
      },
      read: (requestOptions) => this.readPartition(partition, requestOptions) as Promise<TState>,
      optimistic: (overlay) =>
        this.addOverlay(partition.key, overlay as SyncOptimisticOverlay<unknown>),
    };
  }

  /** The connection dropped: data is now stale until the subscriptions are restored. */
  disconnected(): void {
    for (const entry of this.entries.values()) {
      entry.generation += 1;
      entry.pending = null;
      entry.catchUpInFlight = null;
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
      this.setSnapshot(entry, { status: "retrying" });
      this.start(entry);
    }
  }

  /** Drops every subscription and cached entry, for a client that is closing. */
  clear(): void {
    this.overlays.clear();
    for (const entry of Array.from(this.entries.values())) this.teardown(entry);
  }

  /**
   * Drops one partition's cached view and persisted copy, restarting its subscription from
   * scratch when listeners remain (for example after an account switch on handshake).
   */
  dropPartition(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) {
      void this.persistence.delete(key);
      return;
    }
    const sub = entry.sub;
    entry.sub = null;
    entry.unobserve?.();
    entry.unobserve = null;
    entry.pending = null;
    entry.catchUpInFlight = null;
    entry.generation += 1;
    entry.hydrated = false;
    this.clearRetry(entry);
    this.dropCommitted(entry.key);
    this.discardView(entry);
    void sub?.release().catch(() => undefined);
    this.reproject(entry, {
      status: "loading",
      hasOlder: false,
      loadingOlder: false,
      error: null,
    });
    if (entry.listeners.size > 0) this.start(entry);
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
    const projected = this.project(partition.key, null);
    const snapshot =
      projected.data === null && projected.pending.size === 0
        ? LOADING
        : { ...LOADING, data: projected.data, pending: projected.pending };
    return {
      ...partition,
      listeners: new Set(),
      snapshot,
      view: null,
      hydrated: false,
      sub: null,
      unobserve: null,
      pending: null,
      catchUpInFlight: null,
      generation: 0,
      syncRequestSeq: 0,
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
    void loaded.then((value) => {
      if (generation !== entry.generation || this.entries.get(entry.key) !== entry) return;
      if (!entry.view) this.hydrate(entry, value);
      this.start(entry);
      return undefined;
    });
  }

  private hydrate(entry: Entry, persisted: PersistedSyncState<unknown> | null): void {
    if (!persisted) return;
    let state: unknown;
    try {
      state = entry.reducer.toSnapshot
        ? entry.reducer.applySnapshot(persisted.state, {
            mode: "snapshot",
            epoch: persisted.cursor.epoch,
            headSeq: persisted.cursor.afterSeq,
            hasOlder: persisted.hasOlder,
            ...(persisted.startSeq !== undefined ? { startSeq: persisted.startSeq } : {}),
          })
        : persisted.state;
    } catch {
      void this.persistence.delete(entry.key);
      return;
    }
    entry.view = {
      cursor: persisted.cursor,
      state,
      hasOlder: persisted.hasOlder,
      ...(persisted.startSeq !== undefined ? { startSeq: persisted.startSeq } : {}),
    };
    entry.hydrated = true;
    this.reproject(entry, { status: "stale", hasOlder: persisted.hasOlder });
  }

  private start(entry: Entry): void {
    if (entry.sub || entry.listeners.size === 0) return;
    let subscribeRequestSeq = 0;
    const sub = this.host.observe<SubscribedResponse>(async (accept) => {
      const requestSeq = ++entry.syncRequestSeq;
      const payload = await this.request(entry, entry.view, { subscribe: true });
      if (!payload.subscriptionId) {
        throw new Error(`Host omitted subscriptionId for ${entry.resource.responseType}`);
      }
      subscribeRequestSeq = requestSeq;
      const subscribed = payload as SubscribedResponse;
      accept(subscribed);
      return subscribed;
    });
    entry.sub = sub;
    entry.unobserve = sub.subscribe({
      snapshot: (payload) => {
        if (entry.sub === sub) this.receiveResponse(entry, payload, subscribeRequestSeq);
      },
      update: (message) => {
        if (entry.sub !== sub || message.type !== entry.resource.updateType) return;
        try {
          this.receiveFrame(entry, message.payload as SyncUpdatePayload<unknown>);
        } catch (error) {
          if (entry.sub === sub) this.fail(entry, error);
        }
      },
      error: (error) => {
        if (entry.sub === sub) this.fail(entry, error, isSubscribeRefusal(error, this.host));
      },
    });
  }

  private receiveResponse(entry: Entry, payload: SyncResponse, requestSeq: number): void {
    let view: SyncView;
    try {
      view = this.foldResponse(entry, entry.view, payload);
    } catch (error) {
      this.fail(entry, error);
      return;
    }
    entry.backoffMs = this.backoff.initialMs;
    this.commit(
      entry,
      view,
      { status: payload.sync?.hasNewer ? "stale" : "ready", error: null },
      requestSeq,
    );
    if (payload.sync?.hasNewer || this.hasUnreconciledCommit(entry.key, requestSeq)) {
      this.triggerCatchUp(entry, "refresh");
    }
  }

  /**
   * Applies-or-classifies one frame against the cursor, owning the cursor rules exactly
   * once: obsolete behind the cursor, out of sync past a gap or in another epoch, or
   * in sync. When in sync it commits (cursor advance plus `applyLive`) unless
   * `commitInSync` is false, in which case an in-sync frame reports `"blocked"` without
   * committing so the live caller can hold it instead. Admission and head removal stay
   * with the callers.
   */
  private applyFrame(
    entry: Entry,
    frame: SyncUpdatePayload<unknown>,
    commitInSync = true,
  ): "applied" | "obsolete" | "blocked" {
    const view = entry.view;
    if (!view) return "blocked";
    const { cursor } = view;
    if (frame.epoch === cursor.epoch && frame.seq <= cursor.afterSeq) return "obsolete";
    if (frame.epoch !== cursor.epoch || frame.prevSeq > cursor.afterSeq) return "blocked";
    if (!commitInSync) return "blocked";
    this.commit(
      entry,
      {
        ...view,
        cursor: { epoch: cursor.epoch, afterSeq: frame.seq },
        state: foldOnto(() => entry.reducer.applyLive(view.state, frame.event, frame)),
      },
      {},
    );
    return "applied";
  }

  /** Presents one live frame: held behind an open hold, applied, dropped as obsolete, or queued. */
  private receiveFrame(entry: Entry, frame: SyncUpdatePayload<unknown>): void {
    // A live frame arriving while a hold is open (including one arriving during a
    // replay pass) joins the back of the hold through the normal admission path.
    if (entry.pending !== null) {
      this.admitToHold(entry, frame);
      return;
    }
    if (!entry.view) return;
    // Decide the flight discriminant before applying: with a flight active an in-sync
    // live frame must not apply live, because the flight's next page may replace the
    // view under it, so it is held instead. `commitInSync` carries that decision into
    // the single applyFrame call; an obsolete frame is still consumed without a hold.
    const result = this.applyFrame(entry, frame, entry.catchUpInFlight === null);
    if (result === "obsolete" || result === "applied") return;
    if (this.admitToHold(entry, frame) === "held") this.triggerCatchUp(entry, "queued-frame");
  }

  /**
   * The one admission path into the pending hold, for newly queued frames
   * and frames arriving behind an open hold alike. Serialized bytes are
   * computed exactly once per insertion; exceeding either budget fails the
   * entry into the normal backoff resubscribe.
   */
  private admitToHold(entry: Entry, frame: SyncUpdatePayload<unknown>): "held" | "failed" {
    entry.pending ??= new PendingHoldQueue();
    if (!entry.pending.admit(frame)) {
      this.fail(entry, pendingHoldError());
      return "failed";
    }
    return "held";
  }

  /**
   * The single join-or-start decision for catch-up. Joining sets only the
   * flag for `reason`: `refresh` (a newer response or a committed overlay)
   * asks the flight for another pass once outstanding work is judged;
   * `epoch-recheck` (only `loadOlder` on its epoch-mismatch branch) asks
   * for one more pass from the current cursor; `queued-frame` sets no
   * flag, because the held frame the flight is already draining, or its
   * next pass, reaches it. With no flight running, starts one.
   */
  private triggerCatchUp(entry: Entry, reason: "refresh" | "epoch-recheck" | "queued-frame"): void {
    const flight = entry.catchUpInFlight;
    if (flight) {
      if (reason === "refresh") flight.refresh = true;
      else if (reason === "epoch-recheck") flight.resetEpoch = true;
      return;
    }
    void this.catchUp(entry);
  }

  /**
   * Runs the entry's single catch-up flight. `catchUpInFlight` is owned by
   * this method alone: a trigger that finds a flight set joins it (via
   * `triggerCatchUp`) instead of issuing a competing read whose older
   * response could commit over a newer cursor. Callers enter only through
   * `triggerCatchUp`, which guarantees no flight is set when it starts one.
   */
  private async catchUp(entry: Entry): Promise<void> {
    const flight = { refresh: false, resetEpoch: false };
    entry.catchUpInFlight = flight;
    const generation = entry.generation;
    try {
      let stuckHeadFrame: SyncUpdatePayload<unknown> | null = null;
      let stuckPasses = 0;
      for (;;) {
        if (generation !== entry.generation) return;
        flight.refresh = false;
        if (!(await this.fetchCatchUpPages(entry, generation))) return;
        if (!this.replayHeldFrames(entry, generation)) return;
        if (generation !== entry.generation) return;
        // An epoch recheck requested during the read is judged before the overlay
        // refresh check and always costs one more pass from the current cursor,
        // regardless of how the overlay settlement came out.
        if (flight.resetEpoch) {
          flight.resetEpoch = false;
          continue;
        }
        // The single post-replay decision, from the work still outstanding. A refresh
        // requested during the read never forces another pass when no work remains
        // (backlog drained and no unreconciled commit): that pass already reconciled
        // everything, and looping would spend one more RPC confirming it.
        const outstanding = this.hasUnreconciledCommit(entry.key, entry.syncRequestSeq);
        const remaining = entry.pending;
        if (!remaining || remaining.isEmpty) {
          // The replay consumed the whole queue; only catch-up releases the hold instance.
          // An overlay committed during replay is reconciled by one more pass before returning.
          entry.pending = null;
          if (outstanding) continue;
          break;
        }
        if (flight.refresh) {
          // A trigger that arrived during the read justifies this next pass; it is not
          // evidence the head is stuck, so this pass does not count toward the drop.
          flight.refresh = false;
          continue;
        }
        const headFrame = remaining.peekHead();
        if (headFrame === stuckHeadFrame) {
          stuckPasses += 1;
        } else {
          stuckHeadFrame = headFrame;
          stuckPasses = 1;
        }
        if (stuckPasses >= MAX_CATCH_UP_STUCK_HEAD_PASSES) {
          // Drop only the stuck head; frames behind it may still resolve on the next pass.
          remaining.consumeHead();
          if (remaining.isEmpty) entry.pending = null;
          stuckHeadFrame = null;
          stuckPasses = 0;
          if (!entry.pending && !outstanding) break;
        }
        // No drop (or work remains after one): the next pass fetches a new page.
      }
    } catch (error) {
      if (generation === entry.generation) this.fail(entry, error);
    } finally {
      if (entry.catchUpInFlight === flight) entry.catchUpInFlight = null;
    }
  }

  /**
   * Replays the held queue in place: each head is applied through `applyFrame` and,
   * unless blocked, removed from this same queue in this same loop, so selection and
   * removal share one queue instance; the first frame the cursor has not reached stops
   * the pass with itself and everything behind it still queued at its measured size,
   * for the next pass to realign first. Returns `false` when the flight died during
   * the replay.
   */
  private replayHeldFrames(entry: Entry, generation: number): boolean {
    const queue = entry.pending;
    if (generation !== entry.generation) return false;
    this.setSnapshot(entry, { status: "ready", error: null });
    if (generation !== entry.generation) return false;
    if (!queue) return true;
    while (!queue.isEmpty) {
      if (generation !== entry.generation) return false;
      const frame = queue.peekHead();
      if (!frame) break;
      if (this.applyFrame(entry, frame) === "blocked") break;
      queue.consumeHead();
    }
    return true;
  }

  /** Folds a host response for a live partition; a snapshot leaves nothing of the saved copy. */
  private foldResponse(entry: Entry, base: SyncView | null, payload: SyncResponse): SyncView {
    const view = fold(entry, base, payload);
    if (payload.sync?.mode === "snapshot") entry.hydrated = false;
    return view;
  }

  /** Fetches `after` pages until the host has nothing newer; `false` when the flight is dead. */
  private async fetchCatchUpPages(entry: Entry, generation: number): Promise<boolean> {
    let view = entry.view;
    for (;;) {
      if (generation !== entry.generation) return false;
      const requestBase = view;
      const requestSeq = ++entry.syncRequestSeq;
      const payload = await this.request(entry, requestBase, {});
      if (generation !== entry.generation) return false;
      if (entry.view !== null && entry.view !== requestBase) {
        // A newer response committed while this request was in flight; re-ask from the
        // current view rather than folding a delta read against an older base over it.
        view = entry.view;
        continue;
      }
      view = this.foldResponse(entry, requestBase, payload);
      this.commit(entry, view, {}, requestSeq);
      if (generation !== entry.generation) return false;
      if (!payload.sync?.hasNewer && !this.hasUnreconciledCommit(entry.key, requestSeq)) {
        return true;
      }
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
        if (current) this.triggerCatchUp(entry, "epoch-recheck");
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

  /** One request apart from any subscription: it leaves the cache and other callers as they were. */
  private async readPartition(
    partition: Partition,
    options?: SyncRequestOptions,
  ): Promise<unknown> {
    const active = this.entries.get(partition.key);
    if (active?.snapshot.status === "ready" && active.view) return active.view.state;
    let view: SyncView | null = null;
    let payload: SyncResponse;
    do {
      payload = await this.request(partition, view, {}, options);
      view = fold(partition, view, payload);
    } while (payload.sync?.hasNewer);
    return view.state;
  }

  private retry(entry: Entry): void {
    if (entry.sub) return;
    this.clearRetry(entry);
    this.setSnapshot(entry, { status: "retrying" });
    this.start(entry);
  }

  private fail(entry: Entry, error: unknown, refused = isRefusal(error)): void {
    const sub = entry.sub;
    entry.sub = null;
    entry.unobserve?.();
    entry.unobserve = null;
    entry.pending = null;
    entry.catchUpInFlight = null;
    entry.generation += 1;
    void sub?.release().catch(() => undefined);
    const failure = error instanceof Error ? error : new Error(String(error));
    if (refused) {
      // The host refused this partition; whatever was cached no longer describes it.
      this.discardView(entry);
      this.dropCommitted(entry.key);
      this.reproject(entry, { status: "error", error: failure, loadingOlder: false });
      return;
    }
    let delay = entry.backoffMs;
    if (error instanceof UnfoldableViewError) {
      this.discardView(entry);
      // A saved copy can be from another version, so ask for a snapshot at once. A view the host
      // itself sent would only fail again, so that one waits like any other failure.
      if (entry.hydrated) delay = 0;
      entry.hydrated = false;
    }
    this.reproject(entry, { status: "retrying", error: failure, loadingOlder: false });
    this.clearRetry(entry);
    if (delay > 0) entry.backoffMs = Math.min(delay * 2, this.backoff.maxMs);
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = null;
      this.retry(entry);
    }, delay);
  }

  private discardView(entry: Entry): void {
    entry.view = null;
    void this.persistence.delete(entry.key);
  }

  private teardown(entry: Entry): void {
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    this.dropCommitted(entry.key);
    entry.generation += 1;
    entry.listeners.clear();
    entry.pending = null;
    entry.catchUpInFlight = null;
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
    const hasCursor = view !== null && view.cursor.epoch.length > 0;
    const message: SyncRequestMessage = {
      type: partition.resource.requestType,
      args: partition.args,
      ...(options.subscribe ? { subscribe: {} } : {}),
      ...(hasCursor ? { sync: view.cursor } : {}),
      ...(page ? { page } : {}),
    };
    return this.host
      .request(message, partition.resource.responseType, requestOptions)
      .then((payload) => {
        if (payload.error) {
          const { errorCode } = payload;
          throw new SyncRpcError(payload.error, isSyncErrorCode(errorCode) ? errorCode : undefined);
        }
        return payload;
      });
  }

  /** Applies a new authoritative view, prunes settled overlays, saves it and tells listeners. */
  private commit(
    entry: Entry,
    view: SyncView,
    patch: Partial<SyncSnapshot<unknown>>,
    reconciledSeq?: number,
  ): void {
    entry.view = view;
    this.pruneCommitted(entry.key, view.state, reconciledSeq);
    this.reproject(entry, { ...patch, hasOlder: view.hasOlder });
    const persisted: PersistedSyncState<unknown> = {
      cursor: view.cursor,
      state: entry.reducer.toSnapshot ? entry.reducer.toSnapshot(view.state) : view.state,
      hasOlder: view.hasOlder,
      ...(view.startSeq !== undefined ? { startSeq: view.startSeq } : {}),
    };
    void this.persistence.save(entry.key, persisted);
  }

  private snapshotOf(key: string): SyncSnapshot<unknown> {
    const entry = this.entries.get(key);
    if (entry) return entry.snapshot;
    const bucket = this.overlays.get(key);
    if (!bucket || bucket.items.length === 0) return LOADING;
    if (!bucket.unsubscribed) {
      const projected = this.project(key, null);
      bucket.unsubscribed = { ...LOADING, data: projected.data, pending: projected.pending };
    }
    return bucket.unsubscribed;
  }

  private addOverlay(key: string, overlay: SyncOptimisticOverlay<unknown>): SyncOptimisticHandle {
    const active: ActiveOverlay = {
      apply: overlay.apply,
      ...(overlay.key !== undefined ? { key: overlay.key } : {}),
      ...(overlay.settled ? { settled: overlay.settled } : {}),
      committed: false,
    };
    let bucket = this.overlays.get(key);
    if (!bucket) {
      bucket = { items: [], unsubscribed: null };
      this.overlays.set(key, bucket);
    }
    bucket.items.push(active);
    bucket.unsubscribed = null;
    const entry = this.entries.get(key);
    if (entry) this.reproject(entry);

    return {
      commit: () => this.commitOverlay(key, active),
      rollback: () => this.removeOverlay(key, active),
    };
  }

  private commitOverlay(key: string, active: ActiveOverlay): void {
    const bucket = this.overlays.get(key);
    if (!bucket || !bucket.items.includes(active) || active.committed) return;
    active.committed = true;

    const entry = this.entries.get(key);
    if (
      !active.settled ||
      !entry ||
      (!entry.sub && entry.snapshot.status === "error") ||
      (entry.view !== null && active.settled(entry.view.state))
    ) {
      this.removeOverlay(key, active);
      return;
    }

    active.committedAtSeq = entry.syncRequestSeq;
    // If a subscription is ready and no catch-up is running, send one cursor check so the overlay
    // settles even when the host coalesced or immediately dispatched the change.
    if (entry.sub && entry.view) {
      this.triggerCatchUp(entry, "refresh");
    }
  }

  private removeOverlay(key: string, active: ActiveOverlay): void {
    const bucket = this.overlays.get(key);
    if (!bucket) return;
    const index = bucket.items.indexOf(active);
    if (index === -1) return;
    bucket.items.splice(index, 1);
    if (bucket.items.length === 0) this.overlays.delete(key);
    else bucket.unsubscribed = null;
    const entry = this.entries.get(key);
    if (entry) this.reproject(entry);
  }

  private pruneCommitted(key: string, authoritative: unknown, reconciledSeq?: number): void {
    const bucket = this.overlays.get(key);
    if (!bucket) return;
    let changed = false;
    bucket.items = bucket.items.filter((overlay) => {
      if (!overlay.committed) return true;
      const satisfied = overlay.settled ? overlay.settled(authoritative) : true;
      const causallyPassed =
        reconciledSeq !== undefined &&
        overlay.committedAtSeq !== undefined &&
        reconciledSeq > overlay.committedAtSeq;
      if (satisfied || causallyPassed) {
        changed = true;
        return false;
      }
      return true;
    });
    if (!changed) return;
    if (bucket.items.length === 0) this.overlays.delete(key);
    else bucket.unsubscribed = null;
  }

  private dropCommitted(key: string): void {
    const bucket = this.overlays.get(key);
    if (!bucket) return;
    const remaining = bucket.items.filter((overlay) => !overlay.committed);
    if (remaining.length === bucket.items.length) return;
    if (remaining.length === 0) this.overlays.delete(key);
    else {
      bucket.items = remaining;
      bucket.unsubscribed = null;
    }
  }

  private hasUnreconciledCommit(key: string, reconciledSeq: number): boolean {
    const bucket = this.overlays.get(key);
    if (!bucket) return false;
    return bucket.items.some(
      (overlay) =>
        overlay.committed &&
        overlay.committedAtSeq !== undefined &&
        overlay.committedAtSeq >= reconciledSeq,
    );
  }

  private project(key: string, base: unknown): { data: unknown; pending: ReadonlySet<string> } {
    const bucket = this.overlays.get(key);
    if (!bucket || bucket.items.length === 0) return { data: base, pending: NO_PENDING };
    let data = base;
    let pending: Set<string> | null = null;
    for (const overlay of bucket.items) {
      data = overlay.apply(data);
      if (overlay.key !== undefined) {
        pending ??= new Set();
        pending.add(overlay.key);
      }
    }
    return { data, pending: pending ?? NO_PENDING };
  }

  private reproject(entry: Entry, patch: Partial<SyncSnapshot<unknown>> = {}): void {
    const projected = this.project(entry.key, entry.view?.state ?? null);
    this.setSnapshot(entry, { ...patch, data: projected.data, pending: projected.pending });
  }

  private setSnapshot(entry: Entry, patch: Partial<SyncSnapshot<unknown>>): void {
    const next = { ...entry.snapshot, ...patch };
    const current = entry.snapshot;
    if (
      next.status === current.status &&
      next.data === current.data &&
      next.hasOlder === current.hasOlder &&
      next.loadingOlder === current.loadingOlder &&
      next.error === current.error &&
      sameStringSet(next.pending, current.pending)
    ) {
      return;
    }
    entry.snapshot = next;
    for (const listener of Array.from(entry.listeners)) {
      if (entry.listeners.has(listener)) listener();
    }
  }
}

function sameStringSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left === right) return true;
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}

/** Folds one response into a view. A `changes` response always extends the view it was asked for. */
function isRefusal(error: unknown): boolean {
  return error instanceof SyncRpcError && error.code !== undefined;
}

/** A host that names no refusal may be refusing with any error, so each one counts. */
function isSubscribeRefusal(error: unknown, host: SyncHost): boolean {
  return isRefusal(error) || (error instanceof SyncRpcError && !host.namesRefusals());
}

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
  const { delta } = payload;
  const state = foldOnto(() => partition.reducer.applyDelta(view.state, delta, meta));
  return { ...view, cursor, state };
}

function foldOnto(apply: () => unknown): unknown {
  try {
    return apply();
  } catch (error) {
    throw new UnfoldableViewError(error);
  }
}

function requireMeta(partition: Partition, payload: SyncResponse): SyncResponseMeta {
  if (!payload.sync) throw new Error(`Missing sync metadata in ${partition.resource.responseType}`);
  return payload.sync;
}

function defaultPage(partition: Partition, view: SyncView | null): SyncPageRequest | undefined {
  if (partition.resource.kind !== "stream") return undefined;
  const limit = partition.pageSize !== undefined ? { limit: partition.pageSize } : {};
  if (view && view.cursor.epoch.length > 0) {
    return { direction: "after", cursor: view.cursor.afterSeq, ...limit };
  }
  // Without a page size the host picks how much of the tail to send.
  return partition.pageSize !== undefined ? { direction: "tail", ...limit } : undefined;
}

/**
 * A saved copy only makes a start faster, so one that throws or rejects must stop nothing. A copy
 * that was deleted is not loaded again until a later save replaces it, in case it is still there.
 */
function guardPersistence(persistence: SyncPersistence): SyncPersistence {
  const deletions = new Map<string, symbol>();
  return {
    load(key) {
      if (deletions.has(key)) return null;
      try {
        const loaded = persistence.load(key);
        return loaded instanceof Promise ? loaded.catch(() => null) : loaded;
      } catch {
        return null;
      }
    },
    async save(key, value) {
      const deletion = deletions.get(key);
      try {
        await persistence.save(key, value);
      } catch {
        return;
      }
      // A save from before the deletion holds what was deleted.
      if (deletions.get(key) === deletion) deletions.delete(key);
    },
    async delete(key) {
      deletions.set(key, Symbol(key));
      try {
        await persistence.delete(key);
      } catch {}
    },
  };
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
