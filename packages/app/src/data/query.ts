import {
  keepPreviousData,
  skipToken,
  useInfiniteQuery,
  useQueries,
  useQuery,
  type InfiniteData,
  type QueryKey,
  type QueryClient,
  type UseInfiniteQueryOptions,
  type UseInfiniteQueryResult,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import { useLayoutEffect, useRef } from "react";

type QueryFnOption<TQueryFnData, TError, TData, TQueryKey extends QueryKey> = NonNullable<
  UseQueryOptions<TQueryFnData, TError, TData, TQueryKey>["queryFn"]
>;

type ReplicaQueryInput<TQueryFnData, TError, TData, TQueryKey extends QueryKey> = Omit<
  UseQueryOptions<TQueryFnData, TError, TData, TQueryKey>,
  | "gcTime"
  | "initialData"
  | "refetchOnMount"
  | "refetchOnReconnect"
  | "refetchOnWindowFocus"
  | "staleTime"
> & {
  pushEvent: string;
};

type FetchQueryInput<TQueryFnData, TError, TData, TQueryKey extends QueryKey> = Omit<
  UseQueryOptions<TQueryFnData, TError, TData, TQueryKey>,
  "initialData" | "placeholderData" | "queryFn" | "staleTime"
> & {
  dataShape: "list" | "value";
  queryFn: QueryFnOption<TQueryFnData, TError, TData, TQueryKey>;
} & (
    | { staleTimeMs: number; immutableWhen?: never }
    | { staleTimeMs?: never; immutableWhen: (data: TQueryFnData) => boolean }
  );

export function useReplicaQuery<
  TQueryFnData,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  input: ReplicaQueryInput<TQueryFnData, TError, TData, TQueryKey>,
  queryClient?: QueryClient,
): UseQueryResult<TData, TError> {
  return useQuery(replicaQueryOptions(input), queryClient);
}

export function useFetchQuery<
  TQueryFnData,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  input: FetchQueryInput<TQueryFnData, TError, TData, TQueryKey>,
  queryClient?: QueryClient,
): UseQueryResult<TData, TError> {
  return useQuery(fetchQueryOptions(input), queryClient);
}

export type FetchQueriesInput<TData> = FetchQueryInput<TData, Error, TData, QueryKey> & {
  /**
   * Slot identity that retains the last resolved non-placeholder data across `queryKey` changes.
   * `useQueries` matches observers by `queryHash`, so changing `queryKey` creates a fresh
   * `QueryObserver` whose `keepPreviousData` receives no prior query; keying the slot here keeps
   * SWR continuity without flashing empty while the next query loads.
   */
  retainKey?: string;
};

export function useFetchQueries<TData>(
  inputs: FetchQueriesInput<TData>[],
): UseQueryResult<TData, Error>[] {
  const retainedRef = useRef<Map<string, TData>>(new Map());
  const results = useQueries({
    queries: inputs.map((input) => {
      const { retainKey, ...queryInput } = input;
      const options = fetchQueryOptions(queryInput);
      const retained =
        retainKey && queryInput.enabled !== false ? retainedRef.current.get(retainKey) : undefined;
      if (retained === undefined) return options;
      return { ...options, placeholderData: retained };
    }),
  });
  useLayoutEffect(() => {
    const activeKeys = new Set<string>();
    for (let index = 0; index < inputs.length; index += 1) {
      const input = inputs[index];
      if (!input?.retainKey || input.enabled === false) continue;
      activeKeys.add(input.retainKey);
      const result = results[index];
      if (result?.data !== undefined && !result.isPlaceholderData) {
        retainedRef.current.set(input.retainKey, result.data);
      }
    }
    for (const key of retainedRef.current.keys()) {
      if (!activeKeys.has(key)) retainedRef.current.delete(key);
    }
  }, [inputs, results]);
  return results;
}

export function replicaQueryOptions<
  TQueryFnData,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  input: ReplicaQueryInput<TQueryFnData, TError, TData, TQueryKey>,
): UseQueryOptions<TQueryFnData, TError, TData, TQueryKey> {
  const { pushEvent, meta, ...options } = input;
  return {
    ...options,
    gcTime: Infinity,
    meta: {
      ...meta,
      serverDataPolicy: {
        class: "replica",
        pushEvent,
      },
    },
    queryFn: options.queryFn ?? skipToken,
    // Pushes keep a replica fresh; a mount only refetches what an invalidation marked stale
    // while nothing observed it.
    refetchOnMount: (query) => query.state.isInvalidated,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    staleTime: Infinity,
  };
}

export function fetchQueryOptions<
  TQueryFnData,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  input: FetchQueryInput<TQueryFnData, TError, TData, TQueryKey>,
): UseQueryOptions<TQueryFnData, TError, TData, TQueryKey> {
  if (!input.immutableWhen && !Number.isFinite(input.staleTimeMs)) {
    throw new Error("Fetch queries must declare a finite staleTimeMs.");
  }

  const { dataShape, meta, staleTimeMs, immutableWhen, ...options } = input;
  return {
    ...options,
    ...(dataShape === "list" ? { placeholderData: keepPreviousData } : {}),
    meta: {
      ...meta,
      serverDataPolicy: {
        class: "fetch",
        dataShape,
      },
    },
    refetchOnMount: options.refetchOnMount ?? (immutableWhen ? true : "always"),
    staleTime: immutableWhen
      ? (query) =>
          query.state.data !== undefined && immutableWhen(query.state.data) ? Infinity : 0
      : staleTimeMs,
  };
}

type FetchInfiniteQueryInput<TPage, TQueryKey extends QueryKey, TPageParam> = Omit<
  UseInfiniteQueryOptions<TPage, Error, InfiniteData<TPage, TPageParam>, TQueryKey, TPageParam>,
  "initialData" | "placeholderData" | "staleTime"
> & {
  staleTimeMs: number;
  /**
   * Whether the previous key's pages may stand in for this key's while they load. Defaults to
   * always; a list whose key also names what it lists (a workspace, a version) lets only another
   * search of the same list stand in.
   */
  keepPreviousWhen?: (previousKey: TQueryKey) => boolean;
};

/**
 * A paged list read on demand. Like a `list` fetch query, the previous key's pages stand in while
 * the next key loads, so a list does not blank between searches.
 */
export function useFetchInfiniteQuery<TPage, TQueryKey extends QueryKey, TPageParam>(
  input: FetchInfiniteQueryInput<TPage, TQueryKey, TPageParam>,
): UseInfiniteQueryResult<InfiniteData<TPage, TPageParam>, Error> {
  if (!Number.isFinite(input.staleTimeMs)) {
    throw new Error("Fetch queries must declare a finite staleTimeMs.");
  }
  const { meta, staleTimeMs, keepPreviousWhen, ...options } = input;
  return useInfiniteQuery({
    ...options,
    placeholderData: keepPreviousWhen
      ? (previous, previousQuery) =>
          previousQuery && keepPreviousWhen(previousQuery.queryKey) ? previous : undefined
      : keepPreviousData,
    meta: {
      ...meta,
      serverDataPolicy: { class: "fetch", dataShape: "list" },
    },
    refetchOnMount: options.refetchOnMount ?? "always",
    staleTime: staleTimeMs,
  });
}
