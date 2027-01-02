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

const SMALL_DELTA_LIMIT = 64;

const TOUCH_UPSERTED = 0;
const TOUCH_DELETED = 1;
const TOUCH_DELETED_THEN_REINSERTED = 2;
type TouchKind =
  | typeof TOUCH_UPSERTED
  | typeof TOUCH_DELETED
  | typeof TOUCH_DELETED_THEN_REINSERTED;

interface VersionTable {
  readonly base: ReadonlyMap<string, number>;
  readonly overlay: ReadonlyMap<string, number> | null;
}

function readVersion(table: VersionTable | undefined, id: string): number {
  if (table === undefined) return 0;
  if (table.overlay !== null) {
    const overridden = table.overlay.get(id);
    if (overridden !== undefined) return overridden;
  }
  return table.base.get(id) ?? 0;
}

function applyVersionUpdates(
  table: VersionTable | undefined,
  updates: Map<string, number> | null,
): VersionTable | undefined {
  if (updates === null || updates.size === 0) return table;
  if (table === undefined) {
    return { base: updates, overlay: null };
  }
  const baseSize = table.base.size;
  if (baseSize <= 64) {
    const base = new Map(table.base);
    if (table.overlay !== null) {
      for (const [id, seq] of table.overlay) base.set(id, seq);
    }
    for (const [id, seq] of updates) base.set(id, seq);
    return { base, overlay: null };
  }
  const compactLimit = Math.min(1024, Math.max(64, Math.ceil(Math.sqrt(baseSize * 2))));
  const existingOverlaySize = table.overlay === null ? 0 : table.overlay.size;
  if (existingOverlaySize + updates.size > compactLimit) {
    const base = new Map(table.base);
    if (table.overlay !== null) {
      for (const [id, seq] of table.overlay) base.set(id, seq);
    }
    for (const [id, seq] of updates) base.set(id, seq);
    return { base, overlay: null };
  }
  if (table.overlay === null) {
    return { base: table.base, overlay: updates };
  }
  const overlay = new Map(table.overlay);
  for (const [id, seq] of updates) overlay.set(id, seq);
  return { base: table.base, overlay };
}

function lowerBound<TItem>(
  items: readonly TItem[],
  target: TItem,
  compare: (left: TItem, right: TItem) => number,
): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compare(items[mid]!, target) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBound<TItem>(
  items: readonly TItem[],
  target: TItem,
  compare: (left: TItem, right: TItem) => number,
): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compare(items[mid]!, target) <= 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function findItemIndex<TItem>(
  items: readonly TItem[],
  target: TItem,
  compare: (left: TItem, right: TItem) => number,
): number {
  const start = lowerBound(items, target, compare);
  for (let i = start; i < items.length; i += 1) {
    if (items[i] === target) return i;
    if (compare(items[i]!, target) !== 0) break;
  }
  return -1;
}

function moveInCopy<TItem>(
  items: readonly TItem[],
  oldIdx: number,
  targetIdx: number,
  newItem: TItem,
): TItem[] {
  const next = items.slice();
  if (targetIdx === oldIdx || targetIdx === oldIdx + 1) {
    next[oldIdx] = newItem;
  } else if (targetIdx < oldIdx) {
    next.copyWithin(targetIdx + 1, targetIdx, oldIdx);
    next[targetIdx] = newItem;
  } else {
    next.copyWithin(oldIdx, oldIdx + 1, targetIdx);
    next[targetIdx - 1] = newItem;
  }
  return next;
}

function applySingleSortedChange<TItem>(
  items: readonly TItem[],
  prevById: ReadonlyMap<string, TItem>,
  nextById: ReadonlyMap<string, TItem>,
  id: string,
  kind: TouchKind,
  compare: (left: TItem, right: TItem) => number,
): TItem[] | null {
  if (kind === TOUCH_DELETED) {
    const oldIdx = findItemIndex(items, prevById.get(id)!, compare);
    if (oldIdx === -1) return null;
    const next = items.slice();
    if (oldIdx === next.length - 1) next.pop();
    else next.splice(oldIdx, 1);
    return next;
  }

  const newItem = nextById.get(id)!;
  if (kind === TOUCH_DELETED_THEN_REINSERTED) {
    const oldIdx = findItemIndex(items, prevById.get(id)!, compare);
    if (oldIdx === -1) return null;
    const insertIdx = upperBound(items, newItem, compare);
    return moveInCopy(items, oldIdx, insertIdx, newItem);
  }

  if (!prevById.has(id)) {
    const insertIdx = upperBound(items, newItem, compare);
    const next = items.slice();
    if (insertIdx === next.length) next.push(newItem);
    else next.splice(insertIdx, 0, newItem);
    return next;
  }

  const oldItem = prevById.get(id)!;
  const oldIdx = findItemIndex(items, oldItem, compare);
  if (oldIdx === -1) return null;
  if (compare(oldItem, newItem) === 0) {
    const next = items.slice();
    next[oldIdx] = newItem;
    return next;
  }

  const targetIdx = lowerBound(items, newItem, compare);
  // If another existing item compares equal to `newItem`, fall back to full sort to preserve
  // exact Map-insertion-order tie-breaking.
  if (targetIdx < items.length && compare(items[targetIdx]!, newItem) === 0) {
    return null;
  }
  return moveInCopy(items, oldIdx, targetIdx, newItem);
}

function mergeSortedItems<TItem>(
  items: readonly TItem[],
  removedIndices: readonly number[],
  inPlace: readonly { index: number; value: TItem }[],
  toInsert: readonly TItem[],
  compare: (left: TItem, right: TItem) => number,
): TItem[] {
  const next: TItem[] = [];
  let rmPos = 0;
  let ipPos = 0;
  let insPos = 0;
  const rmLen = removedIndices.length;
  const ipLen = inPlace.length;
  const insLen = toInsert.length;

  for (let i = 0; i < items.length; i += 1) {
    if (rmPos < rmLen && i === removedIndices[rmPos]) {
      rmPos += 1;
      continue;
    }
    let existing: TItem = items[i]!;
    if (ipPos < ipLen && i === inPlace[ipPos]!.index) {
      existing = inPlace[ipPos]!.value;
      ipPos += 1;
    }
    while (insPos < insLen && compare(existing, toInsert[insPos]!) > 0) {
      next.push(toInsert[insPos]!);
      insPos += 1;
    }
    next.push(existing);
  }
  while (insPos < insLen) {
    next.push(toInsert[insPos]!);
    insPos += 1;
  }
  return next;
}

function combineAndSortInserts<TItem>(
  movedUpdates: TItem[],
  newInserts: TItem[],
  compare: (left: TItem, right: TItem) => number,
): TItem[] | null {
  if (movedUpdates.length > 1) {
    movedUpdates.sort(compare);
    for (let i = 1; i < movedUpdates.length; i += 1) {
      if (compare(movedUpdates[i - 1]!, movedUpdates[i]!) === 0) {
        return null;
      }
    }
  }
  // Place moved updates before new inserts so stable sort preserves Map order on ties between them.
  let toInsert: TItem[];
  if (movedUpdates.length === 0) {
    toInsert = newInserts;
  } else if (newInserts.length === 0) {
    toInsert = movedUpdates;
  } else {
    toInsert = movedUpdates;
    for (let i = 0; i < newInserts.length; i += 1) toInsert.push(newInserts[i]!);
  }
  if (toInsert.length > 1) toInsert.sort(compare);
  return toInsert;
}

function applyMultiSortedChanges<TItem>(
  items: readonly TItem[],
  prevById: ReadonlyMap<string, TItem>,
  nextById: ReadonlyMap<string, TItem>,
  touched: Map<string, TouchKind>,
  compare: (left: TItem, right: TItem) => number,
): TItem[] | null {
  const removedIndices: number[] = [];
  const inPlace: Array<{ index: number; value: TItem }> = [];
  const movedUpdates: TItem[] = [];
  const newInserts: TItem[] = [];

  for (const [id, kind] of touched) {
    if (kind === TOUCH_DELETED) {
      const oldIdx = findItemIndex(items, prevById.get(id)!, compare);
      if (oldIdx === -1) return null;
      removedIndices.push(oldIdx);
      continue;
    }
    if (kind === TOUCH_DELETED_THEN_REINSERTED) {
      const oldIdx = findItemIndex(items, prevById.get(id)!, compare);
      if (oldIdx === -1) return null;
      removedIndices.push(oldIdx);
      newInserts.push(nextById.get(id)!);
      continue;
    }
    if (!prevById.has(id)) {
      newInserts.push(nextById.get(id)!);
      continue;
    }
    const oldItem = prevById.get(id)!;
    const newItem = nextById.get(id)!;
    const oldIdx = findItemIndex(items, oldItem, compare);
    if (oldIdx === -1) return null;
    if (compare(oldItem, newItem) === 0) {
      inPlace.push({ index: oldIdx, value: newItem });
    } else {
      const lo = lowerBound(items, newItem, compare);
      if (lo < items.length && compare(items[lo]!, newItem) === 0) return null;
      removedIndices.push(oldIdx);
      movedUpdates.push(newItem);
    }
  }

  if (removedIndices.length === 0 && movedUpdates.length === 0 && newInserts.length === 0) {
    const next = items.slice();
    for (let i = 0; i < inPlace.length; i += 1) {
      const entry = inPlace[i]!;
      next[entry.index] = entry.value;
    }
    return next;
  }

  const toInsert = combineAndSortInserts(movedUpdates, newInserts, compare);
  if (toInsert === null) return null;

  if (removedIndices.length > 1) removedIndices.sort((a, b) => a - b);
  if (inPlace.length > 1) inPlace.sort((a, b) => a.index - b.index);
  return mergeSortedItems(items, removedIndices, inPlace, toInsert, compare);
}

function buildNextItems<TItem>(
  prevItems: readonly TItem[],
  prevById: ReadonlyMap<string, TItem>,
  nextById: ReadonlyMap<string, TItem>,
  touched: Map<string, TouchKind> | null,
  compare: ((left: TItem, right: TItem) => number) | undefined,
): TItem[] {
  if (compare !== undefined) {
    let nextItems: TItem[] | null = null;
    if (touched !== null && prevItems.length > 0) {
      if (touched.size === 1) {
        const [onlyId, onlyKind] = touched.entries().next().value!;
        nextItems = applySingleSortedChange(
          prevItems,
          prevById,
          nextById,
          onlyId,
          onlyKind,
          compare,
        );
      } else if (prevItems.length > SMALL_DELTA_LIMIT) {
        nextItems = applyMultiSortedChanges(prevItems, prevById, nextById, touched, compare);
      }
    }
    if (nextItems !== null) return nextItems;
    const rebuilt = Array.from(nextById.values());
    rebuilt.sort(compare);
    return rebuilt;
  }

  if (touched !== null) {
    let pureAppends = true;
    for (const [id, kind] of touched) {
      if (kind !== TOUCH_UPSERTED || prevById.has(id)) {
        pureAppends = false;
        break;
      }
    }
    if (pureAppends) {
      const nextItems = prevItems.slice();
      for (const id of touched.keys()) nextItems.push(nextById.get(id)!);
      return nextItems;
    }
  }
  return Array.from(nextById.values());
}

interface DeltaAccumulator<TItem> {
  nextById: Map<string, TItem> | null;
  seqUpdates: Map<string, number> | null;
  touched: Map<string, TouchKind> | null;
  trackIncremental: boolean;
  changed: boolean;
}

function recordTouch<TItem>(acc: DeltaAccumulator<TItem>, id: string, isRemoval: boolean): void {
  if (!acc.trackIncremental) return;
  if (acc.touched === null) acc.touched = new Map();
  if (isRemoval) {
    acc.touched.set(id, TOUCH_DELETED);
  } else {
    const existingKind = acc.touched.get(id);
    if (existingKind === undefined) {
      acc.touched.set(id, TOUCH_UPSERTED);
    } else if (existingKind === TOUCH_DELETED) {
      acc.touched.delete(id);
      acc.touched.set(id, TOUCH_DELETED_THEN_REINSERTED);
    }
  }
  if (acc.touched.size > SMALL_DELTA_LIMIT) {
    acc.trackIncremental = false;
    acc.touched = null;
  }
}

function readCurrentSeq<TItem>(
  acc: DeltaAccumulator<TItem>,
  prevVersions: VersionTable | undefined,
  id: string,
): number {
  if (acc.seqUpdates !== null) {
    const updated = acc.seqUpdates.get(id);
    if (updated !== undefined) return updated;
  }
  return readVersion(prevVersions, id);
}

/**
 * Folds collection snapshots and deltas into `CollectionState`. A change older than the one already
 * applied to an item is ignored, so replays and overlapping catch-up pages are harmless.
 */
export function createCollectionReducer<TItem, TMeta>(
  resource: SyncCollectionDescriptor<string, never, TItem, TMeta>,
): CollectionReducer<TItem, TMeta> {
  // The sequence of the last change applied to each id, removals included. Private to the reducer
  // so `CollectionState` stays plain data.
  const versions = new WeakMap<CollectionState<TItem, TMeta>, VersionTable>();
  const compare = resource.compare;

  const applyChanges = (
    state: CollectionState<TItem, TMeta>,
    delta: SyncCollectionDelta<TItem, TMeta>,
  ): CollectionState<TItem, TMeta> => {
    const prevById = state.byId;
    const prevVersions = versions.get(state);
    const meta = delta.meta === undefined ? state.meta : delta.meta;

    if (delta.removals.length === 0 && delta.upserts.length === 0) {
      if (meta === state.meta) return state;
      const nextState: CollectionState<TItem, TMeta> = {
        items: state.items,
        byId: prevById,
        meta,
      };
      if (prevVersions !== undefined) versions.set(nextState, prevVersions);
      return nextState;
    }

    const acc: DeltaAccumulator<TItem> = {
      nextById: null,
      seqUpdates: null,
      touched: null,
      trackIncremental: true,
      changed: false,
    };

    const removals = delta.removals;
    for (let i = 0; i < removals.length; i += 1) {
      const removal = removals[i]!;
      const id = removal.id;
      if (removal.seq <= readCurrentSeq(acc, prevVersions, id)) continue;
      if (acc.seqUpdates === null) acc.seqUpdates = new Map();
      acc.seqUpdates.set(id, removal.seq);
      const activeById = acc.nextById ?? prevById;
      if (activeById.has(id)) {
        if (acc.nextById === null) acc.nextById = new Map(prevById);
        acc.nextById.delete(id);
        acc.changed = true;
        recordTouch(acc, id, true);
      }
    }

    const upserts = delta.upserts;
    for (let i = 0; i < upserts.length; i += 1) {
      const entry = upserts[i]!;
      const value = entry.value;
      const id = resource.itemId(value);
      if (entry.seq <= readCurrentSeq(acc, prevVersions, id)) continue;
      if (acc.seqUpdates === null) acc.seqUpdates = new Map();
      acc.seqUpdates.set(id, entry.seq);
      if (acc.nextById === null) acc.nextById = new Map(prevById);
      acc.nextById.set(id, value);
      acc.changed = true;
      recordTouch(acc, id, false);
    }

    if (!acc.changed) {
      if (meta === state.meta) return state;
      const nextState: CollectionState<TItem, TMeta> = {
        items: state.items,
        byId: prevById,
        meta,
      };
      const nextVersions = applyVersionUpdates(prevVersions, acc.seqUpdates);
      if (nextVersions !== undefined) versions.set(nextState, nextVersions);
      return nextState;
    }

    const finalById = acc.nextById!;
    const nextItems = buildNextItems(state.items, prevById, finalById, acc.touched, compare);
    const nextState: CollectionState<TItem, TMeta> = { items: nextItems, byId: finalById, meta };
    const nextVersions = applyVersionUpdates(prevVersions, acc.seqUpdates);
    if (nextVersions !== undefined) versions.set(nextState, nextVersions);
    return nextState;
  };

  return {
    applySnapshot: (snapshot) => {
      const snapshotItems = snapshot.items;
      const len = snapshotItems.length;
      const byId = new Map<string, TItem>();
      const seqById = new Map<string, number>();
      const items: TItem[] = [];
      for (let i = 0; i < len; i += 1) {
        const entry = snapshotItems[i]!;
        const value = entry.value;
        const id = resource.itemId(value);
        byId.set(id, value);
        seqById.set(id, entry.seq);
        items.push(value);
      }
      const finalItems = byId.size === len ? items : Array.from(byId.values());
      if (compare) finalItems.sort(compare);
      const state: CollectionState<TItem, TMeta> = {
        items: finalItems,
        byId,
        meta: snapshot.meta,
      };
      versions.set(state, { base: seqById, overlay: null });
      return state;
    },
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
