import { randomUUID } from "node:crypto";
import type {
  SyncedResourceCursor,
  SyncedResourceDefinition,
  SyncedResourceScope,
  SyncedResourceScopeShape,
  SyncedResourceValue,
} from "@getpaseo/protocol/synced-resource";
import type { z } from "zod";
import type { SessionOutboundMessage } from "../../messages.js";
import type { OwnedSubscription, SessionDelivery } from "../owned-subscriptions/index.js";

export interface SyncedResourceUpdate<Value> {
  generation: string;
  seq: number;
  data: Value;
}

export type SyncedResourceSnapshotResult<Value> =
  | { mode: "snapshot"; generation: string; seq: number; data: Value }
  | { mode: "unchanged"; generation: string; seq: number };

export interface SyncedResourceSource<Scope, Value> {
  readonly generation: string;
  snapshot(
    scope: Scope,
    cursor?: SyncedResourceCursor,
  ): Promise<SyncedResourceSnapshotResult<Value>>;
  subscribe(
    scope: Scope,
    cursor: SyncedResourceCursor | undefined,
    emit: (update: SyncedResourceUpdate<Value>) => void,
  ): Promise<{ result: SyncedResourceSnapshotResult<Value>; unsubscribe: () => void }>;
  notifyChanged(scope: Scope): Promise<void>;
  close(): void;
}

export interface CreateSyncedResourceSourceOptions<
  TPrefix extends string,
  TScope extends SyncedResourceScopeShape,
  TValue extends z.ZodTypeAny,
> {
  resource: SyncedResourceDefinition<TPrefix, TScope, TValue>;
  generation?: string;
  read: (scope: SyncedResourceScope<TScope>) => Promise<SyncedResourceValue<TValue>>;
  onChange?: (notify: (scope: SyncedResourceScope<TScope>) => void) => () => void;
  shouldNotify?: (scope: SyncedResourceScope<TScope>) => boolean | Promise<boolean>;
  onError?: (error: unknown, scope: SyncedResourceScope<TScope>) => void;
}

export function createSyncedResourceSource<
  TPrefix extends string,
  TScope extends SyncedResourceScopeShape,
  TValue extends z.ZodTypeAny,
>(
  options: CreateSyncedResourceSourceOptions<TPrefix, TScope, TValue>,
): SyncedResourceSource<SyncedResourceScope<TScope>, SyncedResourceValue<TValue>> {
  type Scope = SyncedResourceScope<TScope>;
  type Value = SyncedResourceValue<TValue>;

  const { resource, read, shouldNotify, onError } = options;
  const generation = options.generation ?? randomUUID();
  const seqByScope = new Map<string, number>();
  const subscribersByScope = new Map<string, Set<(update: SyncedResourceUpdate<Value>) => void>>();
  const chains = new Map<string, Promise<void>>();
  let closed = false;

  const enqueueScope = <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const prev = chains.get(key) ?? Promise.resolve();
    const next = prev.then(task, task);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    chains.set(key, settled);
    void settled.then(() => {
      if (chains.get(key) === settled) chains.delete(key);
      return undefined;
    });
    return next;
  };

  const computeSnapshot = async (
    key: string,
    scope: Scope,
    cursor?: SyncedResourceCursor,
  ): Promise<SyncedResourceSnapshotResult<Value>> => {
    const seq = seqByScope.get(key) ?? 0;
    if (cursor && cursor.generation === generation && cursor.afterSeq === seq) {
      return { mode: "unchanged", generation, seq };
    }
    const data = await read(scope);
    return { mode: "snapshot", generation, seq, data };
  };

  const notifyChanged = (rawScope: Scope): Promise<void> => {
    if (closed) return Promise.resolve();
    const scope = resource.pickScope(rawScope);
    const key = resource.scopeKey(scope);
    return enqueueScope(key, async () => {
      if (closed) return;
      if (shouldNotify && !(await shouldNotify(scope))) return;
      if (closed) return;
      const nextSeq = (seqByScope.get(key) ?? 0) + 1;
      seqByScope.set(key, nextSeq);
      const subscribers = subscribersByScope.get(key);
      if (!subscribers || subscribers.size === 0) return;
      const data = await read(scope);
      if (closed) return;
      const update: SyncedResourceUpdate<Value> = { generation, seq: nextSeq, data };
      for (const emit of Array.from(subscribers)) {
        if (subscribers.has(emit)) emit(update);
      }
    });
  };

  const unsubscribeChanges =
    options.onChange?.((scope) => {
      void notifyChanged(scope).catch((error) => {
        onError?.(error, scope);
      });
    }) ?? null;

  return {
    generation,
    snapshot(rawScope, cursor) {
      const scope = resource.pickScope(rawScope);
      const key = resource.scopeKey(scope);
      return enqueueScope(key, () => computeSnapshot(key, scope, cursor));
    },
    subscribe(rawScope, cursor, emit) {
      const scope = resource.pickScope(rawScope);
      const key = resource.scopeKey(scope);
      return enqueueScope(key, async () => {
        if (closed) throw new Error(`Synced resource '${resource.prefix}' is closed`);
        const result = await computeSnapshot(key, scope, cursor);
        if (closed) throw new Error(`Synced resource '${resource.prefix}' is closed`);
        let subscribers = subscribersByScope.get(key);
        if (!subscribers) {
          subscribers = new Set();
          subscribersByScope.set(key, subscribers);
        }
        subscribers.add(emit);
        return {
          result,
          unsubscribe: () => {
            const current = subscribersByScope.get(key);
            if (!current) return;
            current.delete(emit);
            if (current.size === 0) subscribersByScope.delete(key);
          },
        };
      });
    },
    notifyChanged,
    close() {
      if (closed) return;
      closed = true;
      unsubscribeChanges?.();
      subscribersByScope.clear();
    },
  };
}

export interface HandleSyncedResourceListRequestOptions<
  TPrefix extends string,
  TScope extends SyncedResourceScopeShape,
  TValue extends z.ZodTypeAny,
> {
  resource: SyncedResourceDefinition<TPrefix, TScope, TValue>;
  source: SyncedResourceSource<SyncedResourceScope<TScope>, SyncedResourceValue<TValue>>;
  delivery: SessionDelivery;
  emitForSource: (message: SessionOutboundMessage, source?: object) => void;
  request: {
    requestId: string;
    subscribe?: { subscriptionId?: string };
    sync?: SyncedResourceCursor;
  } & SyncedResourceScope<TScope>;
  sourceSocket: object | undefined;
  authorize: (scope: SyncedResourceScope<TScope>) => void | Promise<void>;
}

export async function handleSyncedResourceListRequest<
  TPrefix extends string,
  TScope extends SyncedResourceScopeShape,
  TValue extends z.ZodTypeAny,
>(options: HandleSyncedResourceListRequestOptions<TPrefix, TScope, TValue>): Promise<void> {
  const { resource, source, delivery, emitForSource, request, sourceSocket, authorize } = options;
  const scope = resource.pickScope(request);
  let owner: OwnedSubscription | undefined;

  try {
    await authorize(scope);

    if (!request.subscribe) {
      const result = await source.snapshot(scope, request.sync);
      emitForSource(
        {
          type: resource.responseType,
          payload: {
            requestId: request.requestId,
            ...scope,
            sync: { mode: result.mode, generation: result.generation, seq: result.seq },
            ...(result.mode === "snapshot" ? { data: result.data } : {}),
            error: null,
          },
        } as unknown as SessionOutboundMessage,
        sourceSocket,
      );
      return;
    }

    let bootstrap:
      | Promise<{
          result: SyncedResourceSnapshotResult<SyncedResourceValue<TValue>>;
          unsubscribe: () => void;
        }>
      | undefined;
    const legacySlot = `${resource.prefix}:${resource.scopeKey(scope)}`;
    owner = delivery.begin(
      resource.prefix,
      request.subscribe.subscriptionId,
      async () => {
        await bootstrap?.then(
          (subscription) => subscription.unsubscribe(),
          () => undefined,
        );
      },
      legacySlot,
    );

    const pending: Array<SyncedResourceUpdate<SyncedResourceValue<TValue>>> = [];
    let ready = false;
    const emitUpdate = (update: SyncedResourceUpdate<SyncedResourceValue<TValue>>): void => {
      owner?.emit({
        type: resource.updateType,
        payload: {
          ...scope,
          generation: update.generation,
          seq: update.seq,
          data: update.data,
        },
      } as unknown as SessionOutboundMessage);
    };

    bootstrap = source.subscribe(scope, request.sync, (update) => {
      if (owner?.signal.aborted) return;
      if (!ready) pending.push(update);
      else emitUpdate(update);
    });

    const subscription = await bootstrap;
    if (owner.signal.aborted) {
      await owner.release();
      return;
    }

    emitForSource(
      {
        type: resource.responseType,
        payload: {
          requestId: request.requestId,
          subscriptionId: owner.responseId,
          ...scope,
          sync: {
            mode: subscription.result.mode,
            generation: subscription.result.generation,
            seq: subscription.result.seq,
          },
          ...(subscription.result.mode === "snapshot" ? { data: subscription.result.data } : {}),
          error: null,
        },
      } as unknown as SessionOutboundMessage,
      sourceSocket,
    );

    ready = true;
    for (const update of pending) {
      if (
        update.seq > subscription.result.seq ||
        update.generation !== subscription.result.generation
      ) {
        emitUpdate(update);
      }
    }
    pending.length = 0;
  } catch (error) {
    const aborted = owner?.signal.aborted === true;
    await owner?.release().catch(() => undefined);
    if (aborted) return;
    emitForSource(
      {
        type: resource.responseType,
        payload: {
          requestId: request.requestId,
          ...scope,
          error: error instanceof Error ? error.message : String(error),
        },
      } as unknown as SessionOutboundMessage,
      sourceSocket,
    );
  }
}
