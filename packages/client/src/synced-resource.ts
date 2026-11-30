import type { SessionInboundMessage, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import type {
  SyncedResourceDefinition,
  SyncedResourceScope,
  SyncedResourceScopeShape,
  SyncedResourceSyncMeta,
  SyncedResourceValue,
} from "@getpaseo/protocol/synced-resource";
import type { z } from "zod";
import type { OwnedSubscription } from "./connection/owned.js";

export type SyncedResourceStatus = "loading" | "stale" | "ready" | "error";

export interface SyncedResourceSnapshot<Value> {
  status: SyncedResourceStatus;
  data: Value | null;
  error: Error | null;
}

export interface SyncedResourceSubscription<Value> {
  getSnapshot(): SyncedResourceSnapshot<Value>;
  subscribe(listener: () => void): () => void;
  retry(): void;
  release(): Promise<void>;
}

export interface SyncedResourceRequestOptions {
  requestId?: string;
  timeout?: number;
}

export class SyncedResourceRpcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncedResourceRpcError";
  }
}

export interface SyncedResourceObserveOptions extends SyncedResourceRequestOptions {
  signal?: AbortSignal;
}

export interface SyncedResourceResponsePayload<Value> {
  requestId: string;
  subscriptionId?: string;
  sync?: SyncedResourceSyncMeta;
  data?: Value;
  error: string | null;
}

export interface SyncedResourceHost {
  request(
    message: { type: SessionInboundMessage["type"] } & Record<string, unknown>,
    responseType: SessionOutboundMessage["type"],
    options?: SyncedResourceRequestOptions,
  ): Promise<SyncedResourceResponsePayload<unknown>>;
  observe<T extends { subscriptionId: string }>(
    request: (accept: (snapshot: T) => void) => Promise<T>,
    signal?: AbortSignal,
  ): OwnedSubscription<T>;
}

interface CursorState {
  generation: string;
  seq: number;
}

interface CachedEntry<Value> {
  cursor: CursorState;
  data: Value | null;
  snapshot: SyncedResourceSnapshot<Value>;
}

interface ActiveEntry<Value> {
  key: string;
  cursor: CursorState | null;
  data: Value | null;
  snapshot: SyncedResourceSnapshot<Value>;
  listeners: Set<() => void>;
  activeSub: OwnedSubscription<
    SyncedResourceResponsePayload<Value> & { subscriptionId: string }
  > | null;
  unsubObserver: (() => void) | null;
  start: () => void;
}

const DEFAULT_MAX_CACHE_ENTRIES = 64;
const INITIAL_LOADING_SNAPSHOT: SyncedResourceSnapshot<never> = {
  status: "loading",
  data: null,
  error: null,
};

export class SyncedResourceRegistry {
  private readonly maxCacheEntries: number;
  private readonly activeEntries = new Map<string, ActiveEntry<unknown>>();
  private readonly retainedCache = new Map<string, CachedEntry<unknown>>();

  constructor(
    private readonly host: SyncedResourceHost,
    options?: { maxCacheEntries?: number },
  ) {
    this.maxCacheEntries = options?.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
  }

  async read<
    TPrefix extends string,
    TScope extends SyncedResourceScopeShape,
    TValue extends z.ZodTypeAny,
  >(
    resource: SyncedResourceDefinition<TPrefix, TScope, TValue>,
    scope: SyncedResourceScope<TScope>,
    options?: SyncedResourceRequestOptions,
  ): Promise<SyncedResourceValue<TValue>> {
    type Value = SyncedResourceValue<TValue>;
    const pickedScope = resource.pickScope(scope);
    const payload = (await this.host.request(
      {
        type: resource.requestType as SessionInboundMessage["type"],
        ...pickedScope,
      },
      resource.responseType as SessionOutboundMessage["type"],
      options,
    )) as SyncedResourceResponsePayload<Value>;
    if (payload.error) {
      throw new SyncedResourceRpcError(payload.error);
    }
    if (payload.data === undefined) {
      throw new Error(`Missing data in ${resource.responseType}`);
    }
    return payload.data;
  }

  observe<
    TPrefix extends string,
    TScope extends SyncedResourceScopeShape,
    TValue extends z.ZodTypeAny,
  >(
    resource: SyncedResourceDefinition<TPrefix, TScope, TValue>,
    scope: SyncedResourceScope<TScope>,
    options?: SyncedResourceObserveOptions,
  ): SyncedResourceSubscription<SyncedResourceValue<TValue>> {
    type Value = SyncedResourceValue<TValue>;
    const pickedScope = resource.pickScope(scope);
    const key = JSON.stringify([resource.prefix, resource.scopeKey(pickedScope)]);
    const handleListeners = new Set<() => void>();
    let disposed = false;
    let teardown: Promise<void> | null = null;

    const getOrCreateActiveEntry = (): ActiveEntry<Value> => {
      const existing = this.activeEntries.get(key) as ActiveEntry<Value> | undefined;
      if (existing) return existing;

      const cached = this.retainedCache.get(key) as CachedEntry<Value> | undefined;
      if (cached) {
        this.retainedCache.delete(key);
      }

      const entry: ActiveEntry<Value> = {
        key,
        cursor: cached ? cached.cursor : null,
        data: cached ? cached.data : null,
        snapshot: cached
          ? cached.snapshot
          : (INITIAL_LOADING_SNAPSHOT as SyncedResourceSnapshot<Value>),
        listeners: new Set(),
        activeSub: null,
        unsubObserver: null,
        start: () => {
          if (entry.activeSub || entry.listeners.size === 0) return;
          const sub = this.host.observe<
            SyncedResourceResponsePayload<Value> & { subscriptionId: string }
          >(async (accept) => {
            const cursor = entry.cursor;
            const payload = (await this.host.request(
              {
                type: resource.requestType as SessionInboundMessage["type"],
                ...pickedScope,
                subscribe: {},
                ...(cursor
                  ? { sync: { generation: cursor.generation, afterSeq: cursor.seq } }
                  : {}),
              },
              resource.responseType as SessionOutboundMessage["type"],
              options,
            )) as SyncedResourceResponsePayload<Value>;
            if (payload.error) {
              throw new SyncedResourceRpcError(payload.error);
            }
            if (!payload.subscriptionId) {
              throw new Error(`Host omitted subscriptionId for ${resource.responseType}`);
            }
            const snapshot = payload as SyncedResourceResponsePayload<Value> & {
              subscriptionId: string;
            };
            accept(snapshot);
            return snapshot;
          });

          entry.activeSub = sub;
          entry.unsubObserver = sub.subscribe({
            snapshot: (payload) => {
              if (entry.activeSub !== sub) return;
              if (payload.sync?.mode === "unchanged") {
                entry.cursor = { generation: payload.sync.generation, seq: payload.sync.seq };
                if (this.setSnapshot(entry, "ready", entry.data, null)) {
                  this.notifyListeners(entry);
                }
                return;
              }
              if (payload.data !== undefined) {
                if (payload.sync) {
                  entry.cursor = { generation: payload.sync.generation, seq: payload.sync.seq };
                }
                if (this.setSnapshot(entry, "ready", payload.data, null)) {
                  this.notifyListeners(entry);
                }
                return;
              }
              const err = new Error(`Missing data in ${resource.responseType}`);
              if (this.setSnapshot(entry, "error", entry.data, err)) {
                this.notifyListeners(entry);
              }
            },
            update: (message) => {
              if (entry.activeSub !== sub) return;
              if ((message.type as string) !== resource.updateType) return;
              const payload = (
                message as unknown as {
                  payload: { generation: string; seq: number; data: Value };
                }
              ).payload;
              if (
                entry.cursor &&
                entry.cursor.generation === payload.generation &&
                payload.seq <= entry.cursor.seq
              ) {
                return;
              }
              entry.cursor = { generation: payload.generation, seq: payload.seq };
              if (this.setSnapshot(entry, "ready", payload.data, null)) {
                this.notifyListeners(entry);
              }
            },
            error: (error) => {
              if (entry.activeSub !== sub) return;
              entry.unsubObserver?.();
              entry.unsubObserver = null;
              entry.activeSub = null;
              const err = error instanceof Error ? error : new Error(String(error));
              if (this.setSnapshot(entry, "error", entry.data, err)) {
                this.notifyListeners(entry);
              }
            },
          });
        },
      };

      this.activeEntries.set(key, entry as ActiveEntry<unknown>);
      return entry;
    };

    const releaseEntryIfUnused = (entry: ActiveEntry<unknown>): Promise<void> => {
      if (entry.listeners.size > 0) return Promise.resolve();
      if (this.activeEntries.get(entry.key) === entry) {
        this.activeEntries.delete(entry.key);
      }
      if (entry.cursor !== null) {
        this.retainInCache(entry.key, entry.cursor, entry.data);
      }
      entry.unsubObserver?.();
      entry.unsubObserver = null;
      const sub = entry.activeSub;
      entry.activeSub = null;
      if (!sub) return Promise.resolve();
      return sub.release().catch(() => undefined);
    };

    const handle: SyncedResourceSubscription<Value> = {
      getSnapshot: () => {
        const active = this.activeEntries.get(key) as ActiveEntry<Value> | undefined;
        if (active) return active.snapshot;
        const cached = this.retainedCache.get(key) as CachedEntry<Value> | undefined;
        if (cached) return cached.snapshot;
        return INITIAL_LOADING_SNAPSHOT as SyncedResourceSnapshot<Value>;
      },
      subscribe: (listener) => {
        if (disposed) throw new Error("Synced resource subscription released");
        const entry = getOrCreateActiveEntry();
        entry.listeners.add(listener);
        handleListeners.add(listener);
        if (!entry.activeSub && entry.snapshot.status !== "error") {
          entry.start();
        }
        return () => {
          if (!handleListeners.delete(listener)) return;
          entry.listeners.delete(listener);
          if (entry.listeners.size === 0) {
            void releaseEntryIfUnused(entry as ActiveEntry<unknown>);
          }
        };
      },
      retry: () => {
        if (disposed) return;
        const entry = this.activeEntries.get(key) as ActiveEntry<Value> | undefined;
        if (!entry || entry.listeners.size === 0 || entry.activeSub) return;
        const nextStatus: SyncedResourceStatus = entry.cursor !== null ? "stale" : "loading";
        if (this.setSnapshot(entry, nextStatus, entry.data, null)) {
          this.notifyListeners(entry);
        }
        entry.start();
      },
      release: () => {
        if (teardown) return teardown;
        disposed = true;
        options?.signal?.removeEventListener("abort", onAbort);
        const entry = this.activeEntries.get(key);
        for (const listener of handleListeners) {
          entry?.listeners.delete(listener);
        }
        handleListeners.clear();
        teardown = entry ? releaseEntryIfUnused(entry) : Promise.resolve();
        return teardown;
      },
    };

    const onAbort = () => {
      void handle.release();
    };
    if (options?.signal) {
      if (options.signal.aborted) {
        void handle.release();
      } else {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    return handle;
  }

  disconnected(): void {
    for (const entry of this.activeEntries.values()) {
      if (!entry.activeSub) continue;
      if (entry.data !== null || entry.cursor !== null) {
        if (this.setSnapshot(entry, "stale", entry.data, null)) {
          this.notifyListeners(entry);
        }
      }
    }
  }

  clear(): void {
    this.retainedCache.clear();
    for (const entry of Array.from(this.activeEntries.values())) {
      this.activeEntries.delete(entry.key);
      entry.unsubObserver?.();
      entry.unsubObserver = null;
      const sub = entry.activeSub;
      entry.activeSub = null;
      entry.listeners.clear();
      if (sub) void sub.release().catch(() => undefined);
    }
  }

  private setSnapshot<Value>(
    entry: ActiveEntry<Value>,
    status: SyncedResourceStatus,
    data: Value | null,
    error: Error | null,
  ): boolean {
    if (
      entry.snapshot.status === status &&
      Object.is(entry.snapshot.data, data) &&
      entry.snapshot.error === error
    ) {
      return false;
    }
    entry.data = data;
    entry.snapshot = { status, data, error };
    return true;
  }

  private notifyListeners<Value>(entry: ActiveEntry<Value>): void {
    for (const listener of Array.from(entry.listeners)) {
      if (entry.listeners.has(listener)) listener();
    }
  }

  private retainInCache<Value>(key: string, cursor: CursorState, data: Value | null): void {
    if (this.maxCacheEntries <= 0) return;
    if (this.retainedCache.has(key)) {
      this.retainedCache.delete(key);
    }
    this.retainedCache.set(key, {
      cursor,
      data,
      snapshot: { status: "stale", data, error: null },
    });
    while (this.retainedCache.size > this.maxCacheEntries) {
      const oldest = this.retainedCache.keys().next().value;
      if (oldest === undefined) break;
      this.retainedCache.delete(oldest);
    }
  }
}
