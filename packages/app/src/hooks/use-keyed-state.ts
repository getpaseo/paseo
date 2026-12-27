import { useCallback, useState, type Dispatch, type SetStateAction } from "react";

/**
 * `useState` whose value belongs to `key`, for a component that stays mounted while what it shows
 * changes. The first render under a new key already returns `initial`, and a setter made for an
 * earlier key changes nothing, so late async work cannot reach the next owner.
 */
export function useKeyedState<T, K = string>(key: K, initial: T): [T, Dispatch<SetStateAction<T>>] {
  const [state, setState] = useState({ key, value: initial });
  if (!Object.is(state.key, key)) setState({ key, value: initial });
  const set = useCallback(
    (next: SetStateAction<T>) =>
      setState((current) => {
        if (!Object.is(current.key, key)) return current;
        const value = typeof next === "function" ? (next as (value: T) => T)(current.value) : next;
        return Object.is(value, current.value) ? current : { key, value };
      }),
    [key],
  );
  return [Object.is(state.key, key) ? state.value : initial, set];
}

/** An object that lives as long as `key` does. The next key gets one from `create`. */
export function useKeyedObject<T>(key: string, create: () => T): T {
  const [held, setHeld] = useState(() => ({ key, value: create() }));
  if (held.key !== key) setHeld({ key, value: create() });
  return held.value;
}
