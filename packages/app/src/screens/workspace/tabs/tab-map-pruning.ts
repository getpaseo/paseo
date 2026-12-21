import { type Dispatch, type SetStateAction, useEffect } from "react";

export function hasStaleMapKey<T>(
  map: ReadonlyMap<string, T>,
  expectedKeys: ReadonlySet<string>,
): boolean {
  for (const key of map.keys()) {
    if (!expectedKeys.has(key)) {
      return true;
    }
  }
  return false;
}

export function pruneMapToKeys<T>(
  current: Map<string, T>,
  expectedKeys: ReadonlySet<string>,
): Map<string, T> {
  let next: Map<string, T> | null = null;
  for (const key of current.keys()) {
    if (expectedKeys.has(key)) {
      continue;
    }
    if (!next) {
      next = new Map(current);
    }
    next.delete(key);
  }
  return next ?? current;
}

/** Avoids scheduling a pruning state update when the rendered map has no stale keys. */
export function usePruneStaleTabKeys<T>(
  map: Map<string, T>,
  setMap: Dispatch<SetStateAction<Map<string, T>>>,
  expectedKeys: ReadonlySet<string>,
): void {
  useEffect(() => {
    if (!hasStaleMapKey(map, expectedKeys)) {
      return;
    }
    setMap((current) => pruneMapToKeys(current, expectedKeys));
  }, [expectedKeys, map, setMap]);
}
