import type {
  CollectionState,
  SyncCollectionDescriptor,
  SyncReducer,
  SyncSnapshot,
  SyncStore,
  SyncStreamDescriptor,
} from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ServerInfoStatusPayload } from "@getpaseo/protocol/messages";
import { getHostRuntimeStore } from "@/runtime/host-runtime";

export type SyncFeature = keyof NonNullable<ServerInfoStatusPayload["features"]>;

export type SyncClient = Pick<DaemonClient, "getLastServerInfoMessage" | "sync">;

/** The client of one host, and word of when the client or its connection changes. */
export interface HostSyncConnection<Client extends SyncClient = SyncClient> {
  getClient(): Client | null;
  subscribe(listener: () => void): () => void;
}

export function hostRuntimeSyncHost(serverId: string): HostSyncConnection<DaemonClient> {
  const runtime = getHostRuntimeStore();
  return {
    getClient: () => runtime.getClient(serverId),
    subscribe: (listener) => runtime.subscribe(serverId, listener),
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
 * host supports the resource. Whatever it showed last stays on screen as `stale` meanwhile.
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
  const storeOptions = {
    ...(options.reducer ? { reducer: options.reducer } : {}),
    ...(options.pageSize !== undefined ? { pageSize: options.pageSize } : {}),
  };
  // `sync` is overloaded per resource kind; the public overloads above keep callers typed.
  const open = (client: SyncClient) =>
    (client.sync as (...input: unknown[]) => SyncStore<unknown>)(resource, args, storeOptions);

  let active = options.active ?? true;
  let snapshot: SyncSnapshot<unknown> = LOADING;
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

  const keepLast = (): SyncSnapshot<unknown> =>
    snapshot.data === null
      ? LOADING
      : { ...snapshot, status: "stale", loadingOlder: false, error: null };

  // A client store that starts over has no data yet. Keep what is on screen until it does,
  // unless the store already carries optimistic data.
  const forward = (store: SyncStore<unknown>) => {
    const next = store.getSnapshot();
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

  const update = () => {
    const client = listeners.size > 0 ? host.getClient() : null;
    const serverInfo = client?.getLastServerInfoMessage() ?? null;
    const unsupported =
      serverInfo !== null && feature !== undefined && serverInfo.features?.[feature] !== true;
    // The runtime keeps a client across reconnects but clears server info until the handshake.
    // Meanwhile the client store restores its own subscription, so an attached store stays.
    const handshaking = serverInfo === null && client !== null && attached?.client === client;
    const target = active && !unsupported && (serverInfo !== null || handshaking) ? client : null;

    if (target !== (attached?.client ?? null)) {
      detach();
      if (target) attach(target);
    }
    if (attached) forward(attached.store);
    else publish(unsupported ? UNSUPPORTED : keepLast());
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
