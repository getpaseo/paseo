import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  keepPreviousData,
  skipToken,
  useQueries,
  useQuery,
  type QueryFunctionContext,
  type QueryKey,
  type QueryClient,
  type SkipToken,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import { i18n } from "@/i18n/i18next";
import {
  useHostRuntimeConnectionStatus,
  useHostRuntimeConnectionStatuses,
  useHostRuntimeStore,
  type HostRuntimeStore,
} from "@/runtime/host-runtime";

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

type ReadOptions<TQueryFnData, TError, TData, TQueryKey extends QueryKey> = Omit<
  UseQueryOptions<TQueryFnData, TError, TData, TQueryKey>,
  "queryFn" | "staleTime"
> & {
  /** `list` keeps the previous key's data on screen while the next key loads. */
  dataShape: "list" | "value";
} & Freshness<TQueryFnData>;

type LocalQueryInput<TQueryFnData, TError, TData, TQueryKey extends QueryKey> = ReadOptions<
  TQueryFnData,
  TError,
  TData,
  TQueryKey
> & {
  queryFn: QueryFnOption<TQueryFnData, TError, TData, TQueryKey>;
};

export type HostQueryInput<
  TQueryFnData,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
> = ReadOptions<TQueryFnData, TError, TData, TQueryKey> & {
  /** The host to read. Empty while there is none, which reads nothing. */
  serverId: string | null | undefined;
  /**
   * Names the host and what is read, never the connection: a key that changes with it drops the
   * data on screen each time the host goes away.
   */
  queryKey: TQueryKey;
  read:
    | ((client: DaemonClient, context: QueryFunctionContext<TQueryKey>) => Promise<TQueryFnData>)
    | SkipToken;
  enabled?: boolean;
};

export type HostQueriesInput<TData> = HostQueryInput<TData, Error, TData, QueryKey>;

/**
 * A read from a host, asked only while it is online. While it is away the last answer stays in
 * `data`; when it returns a stale answer is read again over it.
 */
export function useHostQuery<
  TQueryFnData,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  input: HostQueryInput<TQueryFnData, TError, TData, TQueryKey>,
  queryClient?: QueryClient,
): UseQueryResult<TData, TError> {
  const runtime = useHostRuntimeStore();
  const status = useHostRuntimeConnectionStatus(input.serverId ?? "");
  return useQuery(onHost(input, runtime, status === "online"), queryClient);
}

/** `useHostQuery` for a list of reads, each asked while its own host is online. */
export function useHostQueries<TData>(
  inputs: HostQueriesInput<TData>[],
  queryClient?: QueryClient,
): UseQueryResult<TData, Error>[] {
  const runtime = useHostRuntimeStore();
  const statuses = useHostRuntimeConnectionStatuses(inputs.map((input) => input.serverId ?? ""));
  const queries = inputs.map((input) =>
    onHost(input, runtime, statuses.get(input.serverId ?? "") === "online"),
  );
  return useQueries({ queries }, queryClient);
}

/** The options of a host read, for `prefetchQuery` and other callers outside render. */
export function hostQueryOptions<
  TQueryFnData,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  input: HostQueryInput<TQueryFnData, TError, TData, TQueryKey>,
  runtime: HostRuntimeStore,
): UseQueryOptions<TQueryFnData, TError, TData, TQueryKey> {
  const status = runtime.getSnapshot(input.serverId ?? "")?.connectionStatus;
  return onHost(input, runtime, status === "online");
}

function onHost<TQueryFnData, TError, TData, TQueryKey extends QueryKey>(
  input: HostQueryInput<TQueryFnData, TError, TData, TQueryKey>,
  runtime: HostRuntimeStore,
  online: boolean,
): UseQueryOptions<TQueryFnData, TError, TData, TQueryKey> {
  const { serverId, read, enabled = true, ...options } = input;
  const queryFn =
    read === skipToken
      ? skipToken
      : async (context: QueryFunctionContext<TQueryKey>) => {
          // Looked up per read, not captured: a reconnect may have replaced the client. A
          // `refetch()` runs even while disabled, so the host may be away.
          const client = runtime.getClient(serverId ?? "");
          const status = runtime.getSnapshot(serverId ?? "")?.connectionStatus;
          if (!client || status !== "online") {
            throw new Error(i18n.t("workspace.terminal.hostDisconnected"));
          }
          return read(client, context);
        };
  return withFreshness<TQueryFnData, TError, TData, TQueryKey>({
    ...options,
    queryFn,
    enabled: enabled && online,
  } as LocalQueryInput<TQueryFnData, TError, TData, TQueryKey>);
}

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

function withFreshness<TQueryFnData, TError, TData, TQueryKey extends QueryKey>(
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
    return {
      ...shaped,
      refetchOnMount: options.refetchOnMount ?? ((query) => query.state.isInvalidated),
      refetchOnReconnect: false,
      refetchOnWindowFocus: false,
      staleTime: Infinity,
    };
  }
  return { ...shaped, refetchOnMount: options.refetchOnMount ?? "always", staleTime: staleTimeMs };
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
    gcTime: Infinity,
    queryFn: input.queryFn ?? skipToken,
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
  return withFreshness(input);
}
