import { useWorkspaceSwitchSubscription } from "@/mobile-panels/switch-cover";
import type {
  CollectionState,
  SyncCollectionDescriptor,
  SyncReducer,
  SyncSnapshot,
  SyncStatus,
  SyncStreamDescriptor,
} from "@getpaseo/client";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { createHostSyncStore, hostRuntimeSyncHost, type SyncFeature } from "./host-store";

export interface UseSyncOptions {
  /** A host without this feature is never asked, and the resource reads `ready` with no data. */
  feature?: SyncFeature;
  /** `false` holds nothing on the host and keeps the last data as `stale`. Default `true`. */
  enabled?: boolean;
  /**
   * Release the host subscription while the retained panel is hidden, and catch up from the
   * cursor when it shows again. Default `true`.
   */
  pauseWhenHidden?: boolean;
  /** Entries per page, for streams that page. The host chooses when omitted. */
  pageSize?: number;
}

export interface UseSyncStreamOptions<TSnapshot, TDelta, TLive, TState> extends UseSyncOptions {
  /** Define it once at module level: every store of one partition folds with the same reducer. */
  reducer: SyncReducer<TSnapshot, TDelta, TLive, TState>;
}

export interface SyncResult<TState> extends SyncSnapshot<TState> {
  /** Retries now after an error. */
  retry: () => void;
  /** Loads the page before the oldest loaded entry, for streams that page backwards. */
  loadOlder: () => Promise<void>;
}

interface ActivatableStore {
  getSnapshot(): unknown;
  subscribe(listener: () => void): () => void;
  setActive(active: boolean): void;
}

/**
 * Mounts a store that pauses while the retained panel it renders in is hidden. `key` names what
 * the store observes: a new key builds a new store, and nothing else does.
 */
export function useActivatedStore<Store extends ActivatableStore>(
  key: string,
  create: (active: boolean) => Store,
  options: Pick<UseSyncOptions, "enabled" | "pauseWhenHidden"> & {
    deferDuringSwitch?: boolean;
  } = {},
): { store: Store; snapshot: ReturnType<Store["getSnapshot"]> } {
  const panelActive = useRetainedPanelActive();
  const active = (options.enabled ?? true) && (panelActive || options.pauseWhenHidden === false);
  // `create` and `active` are new on most renders. Only the key may replace the store.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const store = useMemo(() => create(active), [key]);
  useEffect(() => {
    store.setActive(active);
  }, [store, active]);
  const getSnapshot = store.getSnapshot as () => ReturnType<Store["getSnapshot"]>;
  const deferred = useWorkspaceSwitchSubscription(store.subscribe);
  const snapshot = useSyncExternalStore(
    options.deferDuringSwitch ? deferred : store.subscribe,
    getSnapshot,
    getSnapshot,
  );
  return { store, snapshot };
}

/** Observes a synced resource on a host while the caller is mounted in a visible panel. */
export function useSync<TArgs, TItem, TMeta>(
  serverId: string,
  resource: SyncCollectionDescriptor<string, TArgs, TItem, TMeta>,
  args: TArgs,
  options?: UseSyncOptions,
): SyncResult<CollectionState<TItem, TMeta>>;
export function useSync<TArgs, TSnapshot, TDelta, TLive, TState>(
  serverId: string,
  resource: SyncStreamDescriptor<string, TArgs, TSnapshot, TDelta, TLive>,
  args: TArgs,
  options: UseSyncStreamOptions<TSnapshot, TDelta, TLive, TState>,
): SyncResult<TState>;
export function useSync(
  serverId: string,
  resource:
    | SyncCollectionDescriptor<string, unknown, unknown, unknown>
    | SyncStreamDescriptor<string, unknown, unknown, unknown, unknown>,
  args: unknown,
  options: UseSyncOptions & { reducer?: SyncReducer<unknown, unknown, unknown, unknown> } = {},
): SyncResult<unknown> {
  const { feature, pageSize, reducer } = options;
  // Callers pass `args` inline, so the partition key names the store, not the object's identity.
  const key = JSON.stringify([serverId, resource.prefix, resource.key(args), feature, pageSize]);
  const { store, snapshot } = useActivatedStore(
    key,
    (active) =>
      createHostSyncStore({
        host: hostRuntimeSyncHost(serverId),
        resource: resource as SyncStreamDescriptor<string, unknown, unknown, unknown, unknown>,
        args,
        reducer: reducer as SyncReducer<unknown, unknown, unknown, unknown>,
        feature,
        pageSize,
        active,
      }),
    options,
  );
  return useMemo(
    () => ({ ...snapshot, retry: store.retry, loadOlder: store.loadOlder }),
    [snapshot, store],
  );
}

export interface SyncCollectionResult<TItem, TMeta> {
  status: SyncStatus;
  error: Error | null;
  /** In the resource's order. Empty until the host answers. */
  items: readonly TItem[];
  byId: ReadonlyMap<string, TItem>;
  /** `null` until the host answers. */
  meta: TMeta | null;
  /** Keys of active optimistic overlays on this partition. */
  pending: ReadonlySet<string>;
  retry: () => void;
}

const NO_ITEMS: readonly never[] = [];
const NO_ITEMS_BY_ID: ReadonlyMap<string, never> = new Map<string, never>();

/** `useSync` for a collection, with its items and metadata at hand. */
export function useSyncCollection<TArgs, TItem, TMeta>(
  serverId: string,
  resource: SyncCollectionDescriptor<string, TArgs, TItem, TMeta>,
  args: TArgs,
  options?: Omit<UseSyncOptions, "pageSize">,
): SyncCollectionResult<TItem, TMeta> {
  const { status, error, data, pending, retry } = useSync(serverId, resource, args, options);
  return useMemo(
    () => ({
      status,
      error,
      items: data?.items ?? NO_ITEMS,
      byId: data?.byId ?? NO_ITEMS_BY_ID,
      meta: data?.meta ?? null,
      pending,
      retry,
    }),
    [status, error, data, pending, retry],
  );
}
