import { useCallback, useEffect, useMemo, useReducer } from "react";
import { moveArrayItem } from "./sortable-math";

export const OPTIMISTIC_HOLD_TIMEOUT_MS = 2_000;

export interface DroppedOrder {
  order: readonly string[];
  replaces: readonly string[];
}

export interface ReorderHoldState {
  dropped: DroppedOrder | null;
  /** Per-key epoch bumped on moved rows on native Fabric displace drops to avoid 1-frame transform flash. */
  transformHostKeys: ReadonlyMap<string, number>;
}

export function createInitialReorderHoldState(): ReorderHoldState {
  return { dropped: null, transformHostKeys: new Map() };
}

export const sameKeyOrder = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((key, i) => key === b[i]);

function bumpMovedTransformHostKeys(
  previous: ReadonlyMap<string, number>,
  prevKeys: readonly string[],
  nextKeys: readonly string[],
): ReadonlyMap<string, number> {
  const prevIndex = new Map(prevKeys.map((k, i) => [k, i]));
  const next = new Map<string, number>();
  nextKeys.forEach((key, i) => {
    const epoch = previous.get(key) ?? 0;
    next.set(key, prevIndex.get(key) !== i ? epoch + 1 : epoch);
  });
  return next;
}

export function commitOptimisticReorder(
  state: ReorderHoldState,
  displayedKeys: readonly string[],
  ownerDataKeys: readonly string[],
  fromIndex: number,
  toIndex: number,
  bumpTransformEpochs = true,
): ReorderHoldState {
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= displayedKeys.length ||
    toIndex >= displayedKeys.length ||
    fromIndex === toIndex
  ) {
    return state;
  }
  const nextOrder = moveArrayItem(displayedKeys, fromIndex, toIndex);
  const transformHostKeys = bumpTransformEpochs
    ? bumpMovedTransformHostKeys(state.transformHostKeys, displayedKeys, nextOrder)
    : state.transformHostKeys;
  const dropped = sameKeyOrder(nextOrder, ownerDataKeys)
    ? null
    : { order: nextOrder, replaces: [...ownerDataKeys] };
  return { dropped, transformHostKeys };
}

export function clearOptimisticHold(state: ReorderHoldState): ReorderHoldState {
  return state.dropped === null ? state : { ...state, dropped: null };
}

export function resolveHeldItems<T>(
  data: readonly T[],
  dataKeys: readonly string[],
  dropped: DroppedOrder | null,
): { items: readonly T[]; holdStillValid: boolean } {
  if (!dropped || !sameKeyOrder(dataKeys, dropped.replaces)) {
    return { items: data, holdStillValid: false };
  }
  const indexByKey = new Map(dataKeys.map((k, i) => [k, i]));
  const arranged: T[] = [];
  for (const key of dropped.order) {
    const idx = indexByKey.get(key);
    if (idx === undefined) return { items: data, holdStillValid: false };
    arranged.push(data[idx]);
  }
  return arranged.length === data.length
    ? { items: arranged, holdStillValid: true }
    : { items: data, holdStillValid: false };
}

type HoldAction =
  | {
      type: "commit";
      displayedKeys: readonly string[];
      ownerDataKeys: readonly string[];
      fromIndex: number;
      toIndex: number;
      bumpTransformEpochs: boolean;
    }
  | { type: "clear" };

function holdReducer(state: ReorderHoldState, action: HoldAction): ReorderHoldState {
  return action.type === "clear"
    ? clearOptimisticHold(state)
    : commitOptimisticReorder(
        state,
        action.displayedKeys,
        action.ownerDataKeys,
        action.fromIndex,
        action.toIndex,
        action.bumpTransformEpochs,
      );
}

export function useReorderOrderHold<T>(
  data: readonly T[],
  keyExtractor: (item: T, index: number) => string,
  bumpTransformEpochs: boolean,
  timeoutMs = OPTIMISTIC_HOLD_TIMEOUT_MS,
) {
  const [state, dispatch] = useReducer(holdReducer, undefined, createInitialReorderHoldState);
  const dataKeys = useMemo(() => data.map(keyExtractor), [data, keyExtractor]);
  const resolved = useMemo(
    () => resolveHeldItems(data, dataKeys, state.dropped),
    [data, dataKeys, state.dropped],
  );
  if (state.dropped && !resolved.holdStillValid) dispatch({ type: "clear" });

  useEffect(() => {
    if (!state.dropped || timeoutMs <= 0) return undefined;
    const timer = setTimeout(() => dispatch({ type: "clear" }), timeoutMs);
    return () => clearTimeout(timer);
  }, [state.dropped, timeoutMs]);

  const items = resolved.items;
  const displayedKeys = useMemo(() => items.map(keyExtractor), [items, keyExtractor]);
  const commitReorder = useCallback(
    (fromIndex: number, toIndex: number) =>
      dispatch({
        type: "commit",
        displayedKeys,
        ownerDataKeys: dataKeys,
        fromIndex,
        toIndex,
        bumpTransformEpochs,
      }),
    [bumpTransformEpochs, dataKeys, displayedKeys],
  );

  return { items, displayedKeys, transformHostKeys: state.transformHostKeys, commitReorder };
}
