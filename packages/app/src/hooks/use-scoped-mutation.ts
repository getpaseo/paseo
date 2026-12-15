import { useScopedValue } from "./use-scoped-state";
import {
  MutationObserver,
  useQueryClient,
  type MutationObserverOptions,
} from "@tanstack/react-query";
import { useCallback, useLayoutEffect, useSyncExternalStore } from "react";

// A shared mutation observer updates the options of its in-flight mutation.
// Give each binding its own observer so even a late completion uses its
// original callbacks and the next binding starts idle on the first render.
export function useScopedMutation<TData, TVariables = void>(
  scope: unknown,
  options: MutationObserverOptions<TData, Error, TVariables>,
) {
  const client = useQueryClient();
  const observer = useScopedValue(scope, () => new MutationObserver(client, options));
  useLayoutEffect(() => observer.setOptions(options), [observer, options]);
  const subscribe = useCallback((notify: () => void) => observer.subscribe(notify), [observer]);
  const read = useCallback(() => observer.getCurrentResult(), [observer]);
  const result = useSyncExternalStore(subscribe, read, read);
  const mutate = useCallback(
    (variables: TVariables) => {
      void observer.mutate(variables).catch(() => {
        /* The observer publishes the error. */
      });
    },
    [observer],
  );
  return { ...result, mutate };
}
