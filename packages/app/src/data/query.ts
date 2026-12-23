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

export type ReplicaQueriesInput<TData> = ReplicaQueryInput<TData, Error, TData, QueryKey>;

export function useReplicaQueries<TData>(
  inputs: ReplicaQueriesInput<TData>[],
): UseQueryResult<TData, Error>[] {
  return useQueries({ queries: inputs.map((input) => replicaQueryOptions(input)) });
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

export type FetchQueriesInput<TData> = FetchQueryInput<TData, Error, TData, QueryKey>;

export function useFetchQueries<TData>(
  inputs: FetchQueriesInput<TData>[],
): UseQueryResult<TData, Error>[] {
  return useQueries({ queries: inputs.map((input) => fetchQueryOptions(input)) });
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
