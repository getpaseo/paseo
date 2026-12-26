import {
  type CollectionState,
  createCollectionReducer,
  type SyncCollectionDescriptor,
  type SyncReducer,
  type SyncSnapshot,
  type SyncStore,
  type SyncStreamDescriptor,
} from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ServerInfoStatusPayload } from "@getpaseo/protocol/messages";
import type { SyncCollectionSnapshot, SyncDescriptor } from "@getpaseo/protocol/sync/descriptor";
import { getHostRuntimeStore } from "@/runtime/host-runtime";

export type SyncFeature = keyof NonNullable<ServerInfoStatusPayload["features"]>;

export type SyncClient = Pick<DaemonClient, "getLastServerInfoMessage" | "sync">;

/** Cached snapshot read before handshake so a surface can paint `stale` before the host connects. */
export interface HydratedSyncSnapshot {
  snapshot: unknown;
  hasOlder: boolean;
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

export function hostRuntimeSyncHost(serverId: string): HostSyncConnection<DaemonClient> {
  const runtime = getHostRuntimeStore();
  return {
    getClient: () => runtime.getClient(serverId),
    subscribe: (listener) => runtime.subscribe(serverId, listener),
    readCachedSyncSync: (partitionKey) => {
      const entry = runtime.readCachedSyncRowSync(serverId, partitionKey);
      if (entry === undefined || entry === null) return entry;
      return { snapshot: entry.state, hasOlder: entry.hasOlder, accountId: entry.accountId };
    },
    readCachedSync: async (partitionKey) => {
      const entry = await runtime.readCachedSyncRow(serverId, partitionKey);
      if (!entry) return null;
      return { snapshot: entry.state, hasOlder: entry.hasOlder, accountId: entry.accountId };
    },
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
 * so the surface paints `stale` immediately and transitions seamlessly once the host connects.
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
  const partitionKey = JSON.stringify([
    descriptor.prefix,
    (descriptor.key as (input: unknown) => string)(args),
  ]);
  const streamReducer = options.reducer as
    | SyncReducer<unknown, unknown, unknown, unknown>
    | undefined;
  const canHydrateFromCache =
    descriptor.kind === "collection" || Boolean(streamReducer?.toSnapshot);

  const storeOptions = {
    ...(options.reducer ? { reducer: options.reducer } : {}),
    ...(options.pageSize !== undefined ? { pageSize: options.pageSize } : {}),
  };
  // `sync` is overloaded per resource kind; the public overloads above keep callers typed.
  const open = (client: SyncClient) =>
    (client.sync as (...input: unknown[]) => SyncStore<unknown>)(resource, args, storeOptions);

  let active = options.active ?? true;
  let snapshot: SyncSnapshot<unknown> = LOADING;
  let hydratedFromCache = false;
  let hydratedAccountId: string | null = null;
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

  const decodeCachedSnapshot = (cached: HydratedSyncSnapshot): unknown => {
    const meta = { mode: "snapshot" as const, epoch: "", headSeq: 0, hasOlder: cached.hasOlder };
    if (descriptor.kind === "collection") {
      const reducer = createCollectionReducer(
        descriptor as SyncCollectionDescriptor<string, never, unknown, unknown>,
      );
      return reducer.applySnapshot(
        cached.snapshot as SyncCollectionSnapshot<unknown, unknown>,
        meta,
      );
    }
    if (streamReducer?.toSnapshot) {
      return streamReducer.applySnapshot(cached.snapshot, meta);
    }
    return undefined;
  };

  const applyHydrated = (cached: HydratedSyncSnapshot | null) => {
    cacheHydrationSettled = true;
    if (!cached || attached || snapshot.data !== null) return;
    const currentServerInfo = host.getClient()?.getLastServerInfoMessage() ?? null;
    if (currentServerInfo !== null) {
      if (feature !== undefined && currentServerInfo.features?.[feature] !== true) return;
      if ((currentServerInfo.currentAccount?.id ?? null) !== cached.accountId) return;
    }
    try {
      const data = decodeCachedSnapshot(cached);
      if (data === undefined) return;
      hydratedFromCache = true;
      hydratedAccountId = cached.accountId;
      publish({
        status: "stale",
        data,
        hasOlder: cached.hasOlder,
        loadingOlder: false,
        error: null,
        pending: NO_PENDING,
      });
    } catch {
      // Leave the store at LOADING until the host answers.
    }
  };

  const maybeHydrateBeforeHandshake = () => {
    if (!canHydrateFromCache || cacheHydrationSettled || attached || snapshot.data !== null) {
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
        if (listeners.size === 0 || attached || snapshot.data !== null) return undefined;
        applyHydrated(cached);
        return undefined;
      })
      .catch(() => {
        cacheHydrationInFlight = false;
        cacheHydrationSettled = true;
      });
  };

  // Attempt synchronous hydration during construction so SQLite WAL paints `stale` on frame 1
  // before `useSyncExternalStore` even mounts its subscription.
  const initialServerInfo = host.getClient()?.getLastServerInfoMessage() ?? null;
  const initiallyUnsupported =
    initialServerInfo !== null &&
    feature !== undefined &&
    initialServerInfo.features?.[feature] !== true;
  if (canHydrateFromCache && !initiallyUnsupported && host.readCachedSyncSync) {
    const syncCached = host.readCachedSyncSync(partitionKey);
    if (syncCached !== undefined) applyHydrated(syncCached);
  }

  const keepLast = (): SyncSnapshot<unknown> =>
    snapshot.data === null
      ? LOADING
      : { ...snapshot, status: "stale", loadingOlder: false, error: null };

  // A client store that starts over has no data yet. Keep what is on screen until it does,
  // unless the store already carries optimistic data.
  const forward = (store: SyncStore<unknown>) => {
    const next = store.getSnapshot();
    if (next.data !== null || next.status === "error") {
      hydratedFromCache = false;
      hydratedAccountId = null;
    }
    publish(
      next.status === "loading" && next.data === null && snapshot.data !== null ? keepLast() : next,
    );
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

  const isFeatureUnsupported = (serverInfo: ServerInfoStatusPayload | null): boolean =>
    serverInfo !== null && feature !== undefined && serverInfo.features?.[feature] !== true;

  const clearHydratedIfAccountChanged = (serverInfo: ServerInfoStatusPayload | null): void => {
    if (!hydratedFromCache || serverInfo === null) return;
    if ((serverInfo.currentAccount?.id ?? null) === hydratedAccountId) return;
    hydratedFromCache = false;
    hydratedAccountId = null;
    publish(LOADING);
  };

  const update = () => {
    const client = listeners.size > 0 ? host.getClient() : null;
    const serverInfo = client?.getLastServerInfoMessage() ?? null;
    const unsupported = isFeatureUnsupported(serverInfo);
    clearHydratedIfAccountChanged(serverInfo);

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
      hydratedFromCache = false;
      hydratedAccountId = null;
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
