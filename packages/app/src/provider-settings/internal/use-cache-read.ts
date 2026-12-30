import {
  matchMutation,
  matchQuery,
  useQueryClient,
  type MutationKey,
  type QueryKey,
} from "@tanstack/react-query";
import { useCallback, useSyncExternalStore } from "react";

/** The queries, by exact key, and the writes, by key prefix, that a control is drawn from. */
export interface WatchedCache {
  queries: readonly QueryKey[];
  writes: readonly MutationKey[];
}

/**
 * Reads the query and mutation caches in the render that a change to them causes, so a press is
 * drawn in its own frame. `useMutationState` and `useQuery` report on a later timer, which paints
 * one frame of the old value.
 *
 * Memoize `watched`: a new one subscribes again.
 */
export function useCacheRead(watched: WatchedCache, read: () => string): string {
  const queryClient = useQueryClient();
  const subscribe = useCallback(
    (onChange: () => void) => {
      const stopWatchingWrites = queryClient.getMutationCache().subscribe(({ mutation }) => {
        if (!mutation) return;
        if (watched.writes.some((mutationKey) => matchMutation({ mutationKey }, mutation))) {
          onChange();
        }
      });
      const stopWatchingAnswers = queryClient.getQueryCache().subscribe(({ query }) => {
        if (watched.queries.some((queryKey) => matchQuery({ queryKey, exact: true }, query))) {
          onChange();
        }
      });
      return () => {
        stopWatchingWrites();
        stopWatchingAnswers();
      };
    },
    [queryClient, watched],
  );
  return useSyncExternalStore(subscribe, read, read);
}
