import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";

export const DEFAULT_REORDER_HOLD_TIMEOUT_MS = 1500;

export interface HeldReorder {
  /** Optimistic key order shown until the owner commits a new `data` order. */
  order: readonly string[];
  /** Owner's raw key order at the moment the drop was committed. */
  replaces: readonly string[];
  /** Monotonic identifier scoping timeout recovery to this specific hold. */
  holdId: number;
}

export interface ReorderHoldState {
  held: HeldReorder | null;
  nextHoldId: number;
  /**
   * Per-row transform host epoch counters. Bumped on moved rows only when the active
   * platform driver requires transform host epoch resets (`REQUIRES_TRANSFORM_HOST_EPOCH_RESET`)
   * to prevent RN Fabric's stale Reanimated transform flash on drop.
   */
  transformEpochs: Readonly<Record<string, number>>;
}

export function createReorderHoldState(): ReorderHoldState {
  return {
    held: null,
    nextHoldId: 0,
    transformEpochs: {},
  };
}

/** Returns a new array with the item at `fromIndex` moved to `toIndex`. */
export function moveItem<T>(items: readonly T[], fromIndex: number, toIndex: number): T[] {
  const next = items.slice();
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= next.length ||
    toIndex >= next.length ||
    fromIndex === toIndex
  ) {
    return next;
  }
  const [moved] = next.splice(fromIndex, 1);
  if (moved !== undefined) {
    next.splice(toIndex, 0, moved);
  }
  return next;
}

export function sameKeyOrder(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Keys whose list index changed between `prevKeys` and `nextKeys`. */
export function computeMovedKeys(
  prevKeys: readonly string[],
  nextKeys: readonly string[],
): string[] {
  const moved: string[] = [];
  const limit = Math.max(prevKeys.length, nextKeys.length);
  for (let i = 0; i < limit; i += 1) {
    const key = nextKeys[i];
    if (key !== undefined && prevKeys[i] !== key) {
      moved.push(key);
    }
  }
  return moved;
}

function bumpTransformEpochs(
  current: Readonly<Record<string, number>>,
  keys: readonly string[],
): Readonly<Record<string, number>> {
  if (keys.length === 0) return current;
  const next: Record<string, number> = { ...current };
  for (const key of keys) {
    next[key] = (next[key] ?? 0) + 1;
  }
  return next;
}

export interface CommitReorderHoldInput<T> {
  state: ReorderHoldState;
  ownerData: readonly T[];
  ownerKeys: readonly string[];
  displayedData: readonly T[];
  displayedKeys: readonly string[];
  dragStartKeys: readonly string[];
  movedKey: string;
  fromIndex: number;
  toIndex: number;
  requiresEpochReset: boolean;
}

export type CommitReorderHoldResult<T> =
  | { committed: false; state: ReorderHoldState }
  | {
      committed: true;
      state: ReorderHoldState;
      nextData: T[];
      movedKey: string;
      fromIndex: number;
      toIndex: number;
    };

/**
 * Pure state transition for committing a sortable drop.
 * - Ignores same-slot drops (`fromIndex === toIndex`).
 * - Guards against stale-data commits when the list's displayed key order changed underneath an
 *   in-flight drag or `movedKey` is no longer at `fromIndex`.
 * - Holds the dropped order until `ownerKeys` diverges from `replaces`, and bumps transform host
 *   epochs on moved rows when `requiresEpochReset` is true.
 */
export function commitReorderHold<T>(input: CommitReorderHoldInput<T>): CommitReorderHoldResult<T> {
  const {
    state,
    ownerKeys,
    displayedData,
    displayedKeys,
    dragStartKeys,
    movedKey,
    fromIndex,
    toIndex,
    requiresEpochReset,
  } = input;

  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= displayedKeys.length ||
    toIndex >= displayedKeys.length
  ) {
    return { committed: false, state };
  }

  // Stale-data guard: reject if keys mutated underneath the drag or movedKey shifted away.
  if (!sameKeyOrder(displayedKeys, dragStartKeys) || displayedKeys[fromIndex] !== movedKey) {
    return { committed: false, state };
  }

  const nextData = moveItem(displayedData, fromIndex, toIndex);
  const nextKeys = moveItem(displayedKeys, fromIndex, toIndex);
  const movedKeys = computeMovedKeys(displayedKeys, nextKeys);
  const transformEpochs = requiresEpochReset
    ? bumpTransformEpochs(state.transformEpochs, movedKeys)
    : state.transformEpochs;

  // If the new order already matches the owner's raw order (e.g. a quick round-trip drag before
  // the first async save settled), clear the hold while still notifying the owner.
  if (sameKeyOrder(nextKeys, ownerKeys)) {
    return {
      committed: true,
      state: {
        held: null,
        nextHoldId: state.nextHoldId,
        transformEpochs,
      },
      nextData,
      movedKey,
      fromIndex,
      toIndex,
    };
  }

  const holdId = state.nextHoldId + 1;
  return {
    committed: true,
    state: {
      held: {
        order: nextKeys,
        replaces: ownerKeys.slice(),
        holdId,
      },
      nextHoldId: holdId,
      transformEpochs,
    },
    nextData,
    movedKey,
    fromIndex,
    toIndex,
  };
}

export interface ResolvedReorderHold<T> {
  items: readonly T[];
  keys: readonly string[];
  released: boolean;
  state: ReorderHoldState;
}

/**
 * Arranges the owner's fresh `data` items into the optimistically held order while the owner's
 * raw key order still matches `held.replaces`, or releases the hold as soon as the owner commits
 * any new order.
 */
export function resolveReorderHold<T>(
  ownerData: readonly T[],
  ownerKeys: readonly string[],
  state: ReorderHoldState,
): ResolvedReorderHold<T> {
  const { held } = state;
  if (!held) {
    return { items: ownerData, keys: ownerKeys, released: false, state };
  }

  if (!sameKeyOrder(ownerKeys, held.replaces)) {
    return {
      items: ownerData,
      keys: ownerKeys,
      released: true,
      state: { ...state, held: null },
    };
  }

  const indexByKey = new Map<string, number>();
  for (let i = 0; i < ownerKeys.length; i += 1) {
    const key = ownerKeys[i];
    if (key !== undefined) indexByKey.set(key, i);
  }

  const arranged: T[] = [];
  for (const key of held.order) {
    const index = indexByKey.get(key);
    if (index === undefined) {
      return {
        items: ownerData,
        keys: ownerKeys,
        released: true,
        state: { ...state, held: null },
      };
    }
    const item = ownerData[index];
    if (item !== undefined) arranged.push(item);
  }

  if (arranged.length !== ownerData.length) {
    return {
      items: ownerData,
      keys: ownerKeys,
      released: true,
      state: { ...state, held: null },
    };
  }

  return {
    items: arranged,
    keys: held.order,
    released: false,
    state,
  };
}

/**
 * Timeout recovery if the owner rejects or ignores `onReorder` and never updates `data`.
 * Releases the hold and snaps back to `ownerData` (bumping transform host epochs on Fabric).
 */
export function expireReorderHold(
  state: ReorderHoldState,
  holdId: number,
  requiresEpochReset: boolean,
): ReorderHoldState {
  if (!state.held || state.held.holdId !== holdId) {
    return state;
  }
  const movedKeys = computeMovedKeys(state.held.order, state.held.replaces);
  const transformEpochs = requiresEpochReset
    ? bumpTransformEpochs(state.transformEpochs, movedKeys)
    : state.transformEpochs;
  return {
    held: null,
    nextHoldId: state.nextHoldId,
    transformEpochs,
  };
}

export function useReorderOrderHold<T>({
  data,
  keyExtractor,
  requiresEpochReset,
  holdTimeoutMs = DEFAULT_REORDER_HOLD_TIMEOUT_MS,
}: {
  data: readonly T[];
  keyExtractor: (item: T, index: number) => string;
  requiresEpochReset: boolean;
  holdTimeoutMs?: number;
}) {
  const [state, setState] = useState<ReorderHoldState>(createReorderHoldState);

  const ownerKeys = useMemo(
    () => data.map((item, index) => keyExtractor(item, index)),
    [data, keyExtractor],
  );
  const resolved = useMemo(
    () => resolveReorderHold(data, ownerKeys, state),
    [data, ownerKeys, state],
  );

  useLayoutEffect(() => {
    if (!resolved.released || !state.held) return;
    const releasedHoldId = state.held.holdId;
    setState((prev) =>
      prev.held && prev.held.holdId === releasedHoldId ? { ...prev, held: null } : prev,
    );
  }, [resolved.released, state.held]);

  const activeHoldId = resolved.state.held?.holdId ?? null;
  useEffect(() => {
    if (activeHoldId === null) return undefined;
    const timer = setTimeout(() => {
      setState((prev) => expireReorderHold(prev, activeHoldId, requiresEpochReset));
    }, holdTimeoutMs);
    return () => clearTimeout(timer);
  }, [activeHoldId, holdTimeoutMs, requiresEpochReset]);

  const commit = useCallback(
    (input: {
      dragStartKeys: readonly string[];
      movedKey: string;
      fromIndex: number;
      toIndex: number;
    }): CommitReorderHoldResult<T> => {
      const result = commitReorderHold({
        state: resolved.state,
        ownerData: data,
        ownerKeys,
        displayedData: resolved.items,
        displayedKeys: resolved.keys,
        dragStartKeys: input.dragStartKeys,
        movedKey: input.movedKey,
        fromIndex: input.fromIndex,
        toIndex: input.toIndex,
        requiresEpochReset,
      });
      if (result.committed) {
        setState(result.state);
      }
      return result;
    },
    [data, ownerKeys, requiresEpochReset, resolved.items, resolved.keys, resolved.state],
  );

  return {
    items: resolved.items,
    keys: resolved.keys,
    transformEpochs: resolved.state.transformEpochs,
    commit,
  };
}
