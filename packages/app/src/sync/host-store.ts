import {
  type CollectionState,
  createCollectionReducer,
  decodePersistedSyncState,
  formatSyncPartitionKey,
  type PersistedSyncState,
  type SyncCollectionDescriptor,
  type SyncReducer,
  type SyncSnapshot,
  type SyncStore,
  type SyncStreamDescriptor,
} from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ServerInfoStatusPayload } from "@getpaseo/protocol/messages";
import type { SyncDescriptor } from "@getpaseo/protocol/sync/descriptor";
import { getHostRuntimeStore, type HostRuntimeStore } from "@/runtime/host-runtime";
import { type CachedSyncEntry, toPersistedSyncState } from "@/runtime/replica-cache";

export type SyncFeature = keyof NonNullable<ServerInfoStatusPayload["features"]>;

export type SyncClient = Pick<DaemonClient, "getLastServerInfoMessage" | "sync">;

/** Cached entry read before handshake so a surface can paint `stale` before the host connects. */
export interface HydratedSyncSnapshot {
  persisted: PersistedSyncState<unknown>;
  accountId: string | null;
}

/** The client of one host, and word of when the client or its connection changes. */
export interface HostSyncConnection<Client extends SyncClient = SyncClient> {
  getClient(): Client | null;
  subscribe(listener: () => void): () => void;
  /**
   * Synchronous read of a cached partition before handshake (e.g. SQLite WAL). Returns `undefined`
   * when sync reads are unavailable so the store falls back to `readCachedSync()`, or `null` when
   * definitely absent.
   */
  readCachedSyncSync?(partitionKey: string): HydratedSyncSnapshot | null | undefined;
  /** Asynchronous read of a cached partition before handshake (IndexedDB / unopened SQLite). */
  readCachedSync?(partitionKey: string): Promise<HydratedSyncSnapshot | null>;
}

export type HostRuntimeSyncSource = Pick<
  HostRuntimeStore,
  "getClient" | "subscribe" | "readCachedSyncRowSync" | "readCachedSyncRow"
>;

export function hostRuntimeSyncHost(
  serverId: string,
  runtime: HostRuntimeSyncSource = getHostRuntimeStore(),
): HostSyncConnection<DaemonClient> {
  const toHydrated = (entry: CachedSyncEntry | null): HydratedSyncSnapshot | null =>
    entry ? { persisted: toPersistedSyncState(entry), accountId: entry.accountId } : null;
  return {
    getClient: () => runtime.getClient(serverId),
    subscribe: (listener) => runtime.subscribe(serverId, listener),
    readCachedSyncSync: (partitionKey) => {
      const entry = runtime.readCachedSyncRowSync(serverId, partitionKey);
      return entry === undefined ? undefined : toHydrated(entry);
    },
    readCachedSync: async (partitionKey) =>
      toHydrated(await runtime.readCachedSyncRow(serverId, partitionKey)),
  };
}

interface HostSyncStoreBaseOptions {
  host: HostSyncConnection;
  /** A host without this feature is never asked, and the resource reads `ready` with no data. */
  feature?: SyncFeature;
  /** Whether the store starts active. Default `true`. */
  active?: boolean;
  /** Entries per page, for streams that page. */
  pageSize?: number;
}

export interface HostSyncCollectionOptions<TArgs, TItem, TMeta> extends HostSyncStoreBaseOptions {
  resource: SyncCollectionDescriptor<string, TArgs, TItem, TMeta>;
  args: TArgs;
}

export interface HostSyncStreamOptions<
  TArgs,
  TSnapshot,
  TDelta,
  TLive,
  TState,
> extends HostSyncStoreBaseOptions {
  resource: SyncStreamDescriptor<string, TArgs, TSnapshot, TDelta, TLive>;
  args: TArgs;
  /** Keep it stable: every store of one partition must fold with the same reducer. */
  reducer: SyncReducer<TSnapshot, TDelta, TLive, TState>;
}

/** One synced partition on one host, as the app shows it. */
export interface HostSyncStore<TState> {
  getSnapshot(): SyncSnapshot<TState>;
  subscribe(listener: () => void): () => void;
  /** An inactive store holds nothing on the host and keeps its last data as `stale`. */
  setActive(active: boolean): void;
  retry(): void;
  loadOlder(): Promise<void>;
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

const UNSUPPORTED: SyncSnapshot<never> = Object.freeze({ ...LOADING, status: "ready" });

/**
 * Follows a host's client for one partition. The client store owns the sync itself; this store
 * only decides whether to hold it: while somebody listens, the store is active, and the connected
 * host supports the resource. Before handshake, opted-in partitions hydrate from `ReplicaCache`
 * using the client's own partition codec so the surface paints `stale` immediately and transitions
 * cleanly once the host connects.
 */
export function createHostSyncStore<TArgs, TItem, TMeta>(
  options: HostSyncCollectionOptions<TArgs, TItem, TMeta>,
): HostSyncStore<CollectionState<TItem, TMeta>>;
export function createHostSyncStore<TArgs, TSnapshot, TDelta, TLive, TState>(
  options: HostSyncStreamOptions<TArgs, TSnapshot, TDelta, TLive, TState>,
): HostSyncStore<TState>;
export function createHostSyncStore(
  options: HostSyncStoreBaseOptions & {
    resource: unknown;
    args: unknown;
    reducer?: unknown;
  },
): HostSyncStore<unknown> {
  const { host, feature, resource, args } = options;
  const descriptor = resource as SyncDescriptor;
  const partitionKey = formatSyncPartitionKey(descriptor, args);
  const streamReducer = options.reducer as
    | SyncReducer<unknown, unknown, unknown, unknown>
    | undefined;
  const hydrationReducer =
    descriptor.kind === "collection"
      ? (createCollectionReducer(
          descriptor as SyncCollectionDescriptor<string, never, unknown, unknown>,
        ) as unknown as SyncReducer<unknown, unknown, unknown, unknown>)
      : (streamReducer ?? null);

  const storeOptions = {
    ...(options.reducer ? { reducer: options.reducer } : {}),
    ...(options.pageSize !== undefined ? { pageSize: options.pageSize } : {}),
  };
  // `sync` is overloaded per resource kind; the public overloads above keep callers typed.
  const open = (client: SyncClient) =>
    (client.sync as (...input: unknown[]) => SyncStore<unknown>)(resource, args, storeOptions);

  let active = options.active ?? true;
  let snapshot: SyncSnapshot<unknown> = LOADING;
  // Account that owns the currently displayed `snapshot.data` (both pre-handshake cache and live
  // server data). `undefined` means no data is displayed.
  let displayedAccountId: string | null | undefined;
  let cacheHydrationSettled = false;
  let cacheHydrationInFlight = false;
  let attached: { client: SyncClient; store: SyncStore<unknown>; release: () => void } | null =
    null;
  let unsubscribeHost: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const publish = (next: SyncSnapshot<unknown>) => {
    if (
      next.status === snapshot.status &&
      next.data === snapshot.data &&
      next.hasOlder === snapshot.hasOlder &&
      next.loadingOlder === snapshot.loadingOlder &&
      next.error === snapshot.error &&
      sameStringSet(next.pending, snapshot.pending)
    ) {
      return;
    }
    snapshot = next;
    for (const listener of Array.from(listeners)) listener();
  };

  const isFeatureUnsupported = (serverInfo: ServerInfoStatusPayload | null): boolean =>
    serverInfo !== null && feature !== undefined && serverInfo.features?.[feature] !== true;

  const clearIfAccountChanged = (serverInfo: ServerInfoStatusPayload | null): void => {
    if (serverInfo === null || snapshot.data === null || displayedAccountId === undefined) return;
    if ((serverInfo.currentAccount?.id ?? null) === displayedAccountId) return;
    displayedAccountId = undefined;
    publish(LOADING);
  };

  const applyHydrated = (cached: HydratedSyncSnapshot | null) => {
    cacheHydrationSettled = true;
    if (!cached || !hydrationReducer || attached || snapshot.data !== null) return;
    const currentServerInfo = host.getClient()?.getLastServerInfoMessage() ?? null;
    if (isFeatureUnsupported(currentServerInfo)) return;
    if (
      currentServerInfo !== null &&
      (currentServerInfo.currentAccount?.id ?? null) !== cached.accountId
    ) {
      return;
    }
    try {
      const data = decodePersistedSyncState(hydrationReducer, cached.persisted);
      displayedAccountId = cached.accountId;
      publish({
        status: "stale",
        data,
        hasOlder: cached.persisted.hasOlder,
        loadingOlder: false,
        error: null,
        pending: NO_PENDING,
      });
    } catch {
      // Leave the store at LOADING until the host answers.
    }
  };

  const maybeHydrateBeforeHandshake = () => {
    if (
      !active ||
      !hydrationReducer ||
      cacheHydrationSettled ||
      attached ||
      snapshot.data !== null
    ) {
      return;
    }
    if (host.readCachedSyncSync) {
      const syncCached = host.readCachedSyncSync(partitionKey);
      if (syncCached !== undefined) {
        applyHydrated(syncCached);
        return;
      }
    }
    if (cacheHydrationInFlight || !host.readCachedSync) return;
    cacheHydrationInFlight = true;
    void host
      .readCachedSync(partitionKey)
      .then((cached) => {
        cacheHydrationInFlight = false;
        if (listeners.size === 0 || !active || attached || snapshot.data !== null) return undefined;
        applyHydrated(cached);
        return undefined;
      })
      .catch(() => {
        cacheHydrationInFlight = false;
        cacheHydrationSettled = true;
      });
  };

  // Attempt synchronous pre-handshake hydration during construction so SQLite WAL paints `stale`
  // on frame 1 before `useSyncExternalStore` mounts its subscription. When `serverInfo` is already
  // present, `subscribe()` attaches directly to the client and avoids decoding the same row twice.
  const initialServerInfo = host.getClient()?.getLastServerInfoMessage() ?? null;
  if (active && hydrationReducer && initialServerInfo === null && host.readCachedSyncSync) {
    const syncCached = host.readCachedSyncSync(partitionKey);
    if (syncCached !== undefined) applyHydrated(syncCached);
  }

  const keepLast = (): SyncSnapshot<unknown> =>
    snapshot.data === null
      ? LOADING
      : { ...snapshot, status: "stale", loadingOlder: false, error: null };

  // A client store that starts over has no data yet. Keep what is on screen until it does
  // (unless the host authenticated as a different account, which clears it first).
  const forward = (store: SyncStore<unknown>) => {
    const serverInfo = host.getClient()?.getLastServerInfoMessage() ?? null;
    clearIfAccountChanged(serverInfo);
    const next = store.getSnapshot();
    if (next.data !== null) {
      if (serverInfo !== null) displayedAccountId = serverInfo.currentAccount?.id ?? null;
      publish(next);
      return;
    }
    if (next.status === "loading" && snapshot.data !== null) {
      publish(keepLast());
      return;
    }
    displayedAccountId = undefined;
    publish(next);
  };

  const attach = (client: SyncClient) => {
    const store = open(client);
    const entry = { client, store, release: () => {} };
    attached = entry;
    entry.release = store.subscribe(() => {
      if (attached === entry) forward(store);
    });
  };

  const detach = () => {
    const previous = attached;
    attached = null;
    previous?.release();
  };

  const update = () => {
    const client = listeners.size > 0 ? host.getClient() : null;
    const serverInfo = client?.getLastServerInfoMessage() ?? null;
    const unsupported = isFeatureUnsupported(serverInfo);
    clearIfAccountChanged(serverInfo);

    // The runtime keeps a client across reconnects but clears server info until the handshake.
    // Meanwhile the client store restores its own subscription, so an attached store stays.
    const handshaking = serverInfo === null && client !== null && attached?.client === client;
    const target = active && !unsupported && (serverInfo !== null || handshaking) ? client : null;

    if (target !== (attached?.client ?? null)) {
      detach();
      if (target) attach(target);
    }
    if (attached) {
      forward(attached.store);
    } else if (unsupported) {
      displayedAccountId = undefined;
      publish(UNSUPPORTED);
    } else {
      if (listeners.size > 0) maybeHydrateBeforeHandshake();
      publish(keepLast());
    }
  };

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      unsubscribeHost ??= host.subscribe(update);
      update();
      return () => {
        if (!listeners.delete(listener) || listeners.size > 0) return;
        unsubscribeHost?.();
        unsubscribeHost = null;
        update();
      };
    },
    setActive(next) {
      if (next === active) return;
      active = next;
      update();
    },
    retry() {
      if (attached) attached.store.retry();
      else update();
    },
    loadOlder: () => attached?.store.loadOlder() ?? Promise.resolve(),
  };
}

function sameStringSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left === right) return true;
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}
