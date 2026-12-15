import { useCallback, useLayoutEffect, useMemo, useState, type SetStateAction } from "react";

// The initializer, like a useState initializer, runs only for a new owner.
export function useScopedValue<T>(scope: unknown, initialize: () => T) {
  return useScopedState(scope, initialize)[0];
}

// Like a keyed child, but for local state above a subtree that must keep its
// native views. Old setters belong to the previous visit, even after A → B → A.
export function useScopedState<T>(scope: unknown, initial: T | (() => T)) {
  const owner = useMemo(() => ({ scope }), [scope]);
  function initialize() {
    return { owner, value: typeof initial === "function" ? (initial as () => T)() : initial };
  }
  const [state, setState] = useState(initialize);
  const current = state.owner === owner ? state : initialize();
  if (state !== current) setState(current);
  const set = useCallback(
    (update: SetStateAction<T>) => {
      setState((previous) => {
        if (previous.owner !== owner) return previous;
        const value =
          typeof update === "function" ? (update as (value: T) => T)(previous.value) : update;
        return Object.is(previous.value, value) ? previous : { owner, value };
      });
    },
    [owner],
  );
  return [current.value, set] as const;
}

// Guard delayed UI work even if a later visit has the same logical key.
export function useScopeActive(scope: unknown) {
  const visit = useMemo(() => ({ scope, active: true }), [scope]);
  useLayoutEffect(() => {
    visit.active = true;
    return () => {
      visit.active = false;
    };
  }, [visit]);
  return useCallback(() => visit.active, [visit]);
}
