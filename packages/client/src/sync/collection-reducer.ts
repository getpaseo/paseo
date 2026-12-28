import type {
  SyncCollectionDelta,
  SyncCollectionDescriptor,
  SyncCollectionSnapshot,
} from "@getpaseo/protocol/sync/descriptor";
import type { SyncReducer } from "./reducer.js";

/** A synced collection as callers read it. `items` follows the resource's `compare`. */
export interface CollectionState<TItem, TMeta> {
  readonly items: readonly TItem[];
  readonly byId: ReadonlyMap<string, TItem>;
  readonly meta: TMeta;
}

export type CollectionReducer<TItem, TMeta> = SyncReducer<
  SyncCollectionSnapshot<TItem, TMeta>,
  SyncCollectionDelta<TItem, TMeta>,
  SyncCollectionDelta<TItem, TMeta>,
  CollectionState<TItem, TMeta>
>;

/**
 * Folds collection snapshots and deltas into `CollectionState`. A change older than the one already
 * applied to an item is ignored, so replays and overlapping catch-up pages are harmless.
 */
export function createCollectionReducer<TItem, TMeta>(
  resource: SyncCollectionDescriptor<string, never, TItem, TMeta>,
): CollectionReducer<TItem, TMeta> {
  // The sequence of the last change applied to each id, removals included. Private to the reducer
  // so `CollectionState` stays plain data.
  const versions = new WeakMap<CollectionState<TItem, TMeta>, ReadonlyMap<string, number>>();

  const build = (
    byId: Map<string, TItem>,
    seqById: Map<string, number>,
    meta: TMeta,
  ): CollectionState<TItem, TMeta> => {
    const items = Array.from(byId.values());
    if (resource.compare) items.sort(resource.compare);
    const state: CollectionState<TItem, TMeta> = { items, byId, meta };
    versions.set(state, seqById);
    return state;
  };

  const applyChanges = (
    state: CollectionState<TItem, TMeta>,
    delta: SyncCollectionDelta<TItem, TMeta>,
  ): CollectionState<TItem, TMeta> => {
    const byId = new Map(state.byId);
    const seqById = new Map(versions.get(state));
    let changed = false;
    const isNewer = (id: string, seq: number) => seq > (seqById.get(id) ?? 0);
    for (const removal of delta.removals) {
      if (!isNewer(removal.id, removal.seq)) continue;
      seqById.set(removal.id, removal.seq);
      changed = byId.delete(removal.id) || changed;
    }
    for (const { seq, value } of delta.upserts) {
      const id = resource.itemId(value);
      if (!isNewer(id, seq)) continue;
      seqById.set(id, seq);
      byId.set(id, value);
      changed = true;
    }
    const meta = delta.meta === undefined ? state.meta : delta.meta;
    if (!changed && meta === state.meta) return state;
    return build(byId, seqById, meta);
  };

  return {
    applySnapshot: (snapshot) =>
      build(
        new Map(snapshot.items.map(({ value }) => [resource.itemId(value), value])),
        new Map(snapshot.items.map(({ seq, value }) => [resource.itemId(value), seq])),
        snapshot.meta,
      ),
    applyDelta: (state, delta) => applyChanges(state, delta),
    applyLive: (state, event) => applyChanges(state, event),
    toSnapshot: (state) => {
      const seqById = versions.get(state);
      return {
        items: state.items.map((value) => ({
          seq: seqById?.get(resource.itemId(value)) ?? 0,
          value,
        })),
        meta: state.meta,
      };
    },
  };
}
