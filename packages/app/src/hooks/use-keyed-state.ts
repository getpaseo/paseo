import {
  useCallback,
  useInsertionEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";

interface KeyedEntry<T, K> {
  visit: number;
  key: K;
  value: T;
}

interface KeyedCache<T, K> {
  nextVisit: number;
  committed: KeyedEntry<T, K>;
}

interface KeyedOverride<T> {
  visit: number;
  value: T;
}

/**
 * Owns the per-key visit lifecycle for both keyed hooks. Uncommitted renders stay render-local so
 * aborted or suspended concurrent renders never overwrite or leak speculative values into a later
 * retry with updated inputs; `useInsertionEffect` promotes the winning entry on commit.
 */
function useKeyedVisit<T, K>(
  key: K,
  createValue: () => T,
): { entry: KeyedEntry<T, K>; cacheRef: MutableRefObject<KeyedCache<T, K> | null> } {
  const cacheRef = useRef<KeyedCache<T, K> | null>(null);
  const cache = cacheRef.current;
  const entry: KeyedEntry<T, K> =
    cache !== null && Object.is(cache.committed.key, key)
      ? cache.committed
      : {
          visit: cache === null ? 1 : cache.nextVisit,
          key,
          value: createValue(),
        };

  useInsertionEffect(() => {
    const current = cacheRef.current;
    if (current === null) {
      cacheRef.current = { nextVisit: 2, committed: entry };
    } else if (current.committed !== entry) {
      current.committed = entry;
      current.nextVisit = entry.visit + 1;
    }
  });

  return { entry, cacheRef };
}

/**
 * `useState` whose value belongs to `key`, for a component that stays mounted while what it shows
 * changes. Switching `key` returns `initial` on the first render without a render-phase `setState`
 * retry, and a setter made for an earlier key changes nothing, so late async work cannot reach the
 * next owner.
 */
export function useKeyedState<T, K = string>(key: K, initial: T): [T, Dispatch<SetStateAction<T>>] {
  const { entry, cacheRef } = useKeyedVisit(key, () => initial);
  const [override, setOverride] = useState<KeyedOverride<T> | null>(null);
  const { visit } = entry;
  const set = useCallback<Dispatch<SetStateAction<T>>>(
    (next) => {
      const cache = cacheRef.current;
      if (!cache || cache.committed.visit !== visit) return;
      setOverride((current) => {
        const activeCache = cacheRef.current;
        if (!activeCache || activeCache.committed.visit !== visit) return current;
        const initialValue = activeCache.committed.value;
        const hasActiveOverride = current !== null && current.visit === visit;
        const currentValue = hasActiveOverride ? current.value : initialValue;
        const nextValue =
          typeof next === "function" ? (next as (value: T) => T)(currentValue) : next;
        if (Object.is(nextValue, currentValue)) {
          return current;
        }
        return Object.is(nextValue, initialValue) ? null : { visit, value: nextValue };
      });
    },
    [cacheRef, visit],
  );

  const value = override !== null && override.visit === visit ? override.value : entry.value;
  return [value, set];
}

/** An object that lives as long as `key` does. The next key gets one from `create`. */
export function useKeyedObject<T, K = string>(key: K, create: () => T): T {
  return useKeyedVisit(key, create).entry.value;
}
