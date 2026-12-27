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
  pending: KeyedEntry<T, K> | null;
}

interface KeyedOverride<T> {
  visit: number;
  value: T;
}

function resolveKeyedEntry<T, K>(
  cacheRef: MutableRefObject<KeyedCache<T, K> | null>,
  key: K,
  initial: T,
  create?: () => T,
): KeyedEntry<T, K> {
  const cache = cacheRef.current;
  if (cache === null) {
    const entry: KeyedEntry<T, K> = {
      visit: 1,
      key,
      value: create ? create() : initial,
    };
    cacheRef.current = { nextVisit: 2, committed: entry, pending: null };
    return entry;
  }
  if (Object.is(cache.committed.key, key)) {
    return cache.committed;
  }
  if (cache.pending !== null && Object.is(cache.pending.key, key)) {
    return cache.pending;
  }
  const entry: KeyedEntry<T, K> = {
    visit: cache.nextVisit,
    key,
    value: create ? create() : initial,
  };
  cache.nextVisit += 1;
  cache.pending = entry;
  return entry;
}

/**
 * `useState` whose value belongs to `key`, for a component that stays mounted while what it shows
 * changes. Switching `key` returns `initial` on the first render without a render-phase `setState`
 * retry, and a setter made for an earlier key changes nothing, so late async work cannot reach the
 * next owner.
 */
export function useKeyedState<T, K = string>(key: K, initial: T): [T, Dispatch<SetStateAction<T>>] {
  const cacheRef = useRef<KeyedCache<T, K> | null>(null);
  const entry = resolveKeyedEntry(cacheRef, key, initial);

  useInsertionEffect(() => {
    const cache = cacheRef.current;
    if (cache) {
      cache.committed = entry;
      cache.pending = null;
    }
  });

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
    [visit],
  );

  const value = override !== null && override.visit === visit ? override.value : entry.value;
  return [value, set];
}

/** An object that lives as long as `key` does. The next key gets one from `create`. */
export function useKeyedObject<T, K = string>(key: K, create: () => T): T {
  const cacheRef = useRef<KeyedCache<T, K> | null>(null);
  const entry = resolveKeyedEntry(cacheRef, key, undefined as T, create);

  useInsertionEffect(() => {
    const cache = cacheRef.current;
    if (cache) {
      cache.committed = entry;
      cache.pending = null;
    }
  });

  return entry.value;
}
