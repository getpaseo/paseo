import {
  keepPreviousData,
  QueryObserver,
  skipToken,
  useQueries,
  useQuery,
  type QueryKey,
  type QueryClient,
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
>;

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

type Freshness<TQueryFnData> =
  | {
      /**
       * How old the data may get before a mount or a reconnect reads it again.
       * `"untilInvalidated"` waits for a push, or the runtime's repair after a reconnect.
       */
      staleTimeMs: number | "untilInvalidated";
      immutableWhen?: never;
    }
  | {
      staleTimeMs?: never;
      /** Data this accepts is never stale; anything else always is. */
      immutableWhen: (data: TQueryFnData) => boolean;
    };

export type ReadOptions<TQueryFnData, TError, TData, TQueryKey extends QueryKey> = Omit<
  UseQueryOptions<TQueryFnData, TError, TData, TQueryKey>,
  "queryFn" | "staleTime"
> & {
  /**
   * `list` keeps the previous key's data on screen while the next key loads. A host read keeps it
   * only while the host stays the same.
   */
  dataShape: "list" | "value";
} & Freshness<TQueryFnData>;

export type LocalQueryInput<TQueryFnData, TError, TData, TQueryKey extends QueryKey> = ReadOptions<
  TQueryFnData,
  TError,
  TData,
  TQueryKey
> & {
  queryFn: QueryFnOption<TQueryFnData, TError, TData, TQueryKey>;
};

/** A read from this device, such as AsyncStorage or the desktop bridge. Never from a host. */
export function useLocalQuery<
  TQueryFnData,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  input: LocalQueryInput<TQueryFnData, TError, TData, TQueryKey>,
  queryClient?: QueryClient,
): UseQueryResult<TData, TError> {
  return useQuery(withFreshness(input), queryClient);
}

/** Turns `ReadOptions` into the options React Query takes. */
export function withFreshness<TQueryFnData, TError, TData, TQueryKey extends QueryKey>(
  input: LocalQueryInput<TQueryFnData, TError, TData, TQueryKey>,
): UseQueryOptions<TQueryFnData, TError, TData, TQueryKey> {
  const { dataShape, staleTimeMs, immutableWhen, ...options } = input;
  if (!immutableWhen && staleTimeMs !== "untilInvalidated" && !Number.isFinite(staleTimeMs)) {
    throw new Error("Fetch queries must declare a finite staleTimeMs.");
  }
  const shaped = {
    ...options,
    ...(dataShape === "list" ? { placeholderData: keepPreviousData } : {}),
  } as UseQueryOptions<TQueryFnData, TError, TData, TQueryKey>;

  if (immutableWhen) {
    return {
      ...shaped,
      refetchOnMount: options.refetchOnMount ?? true,
      staleTime: (query) =>
        query.state.data !== undefined && immutableWhen(query.state.data) ? Infinity : 0,
    };
  }
  if (staleTimeMs === "untilInvalidated") {
    const defaults = untilInvalidated<TQueryFnData, TError, TData, TQueryKey>();
    return {
      ...shaped,
      ...defaults,
      refetchOnMount: options.refetchOnMount ?? defaults.refetchOnMount,
    };
  }
  return { ...shaped, refetchOnMount: options.refetchOnMount ?? "always", staleTime: staleTimeMs };
}

/**
 * Freshness of data that something else keeps current, by push or invalidation: a mount only
 * reads again what was marked stale while nothing observed it.
 */
function untilInvalidated<TQueryFnData, TError, TData, TQueryKey extends QueryKey>(): Pick<
  UseQueryOptions<TQueryFnData, TError, TData, TQueryKey>,
  "refetchOnMount" | "refetchOnReconnect" | "refetchOnWindowFocus" | "staleTime"
> {
  return {
    refetchOnMount: (query) => query.state.isInvalidated,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    staleTime: Infinity,
  };
}

export function replicaQueryOptions<
  TQueryFnData,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  input: ReplicaQueryInput<TQueryFnData, TError, TData, TQueryKey>,
): UseQueryOptions<TQueryFnData, TError, TData, TQueryKey> {
  return {
    ...input,
    ...untilInvalidated<TQueryFnData, TError, TData, TQueryKey>(),
    gcTime: Infinity,
    queryFn: input.queryFn ?? skipToken,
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
  return withFreshness(input);
}

/**
 * Keeps a replica query observed outside React, until the returned function is called. Observing it
 * again after it was invalidated or failed while nothing did reads it again.
 */
export function observeReplicaQuery<TData>(
  input: ReplicaQueriesInput<TData>,
  queryClient: QueryClient,
  onChange: () => void,
): () => void {
  const options = { ...replicaQueryOptions(input), refetchOnMount: true };
  return new QueryObserver(queryClient, options).subscribe(onChange);
}
