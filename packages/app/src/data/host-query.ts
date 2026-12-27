import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  skipToken,
  useQueries,
  useQuery,
  type QueryClient,
  type QueryFunctionContext,
  type QueryKey,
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
import { observeQuery, withFreshness, type LocalQueryInput, type ReadOptions } from "./query";

// Apart from `./query` because these sit on the host runtime, which itself reaches `./query`:
// one module for both is an import cycle.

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

export type HostQueriesInput<TQueryFnData, TData = TQueryFnData> = HostQueryInput<
  TQueryFnData,
  Error,
  TData,
  QueryKey
>;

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
export function useHostQueries<TQueryFnData, TData = TQueryFnData>(
  inputs: HostQueriesInput<TQueryFnData, TData>[],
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

/** Keeps a host read observed outside React, re-syncing as the host goes online or offline. */
export function observeHostQuery<
  TQueryFnData,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  input: HostQueryInput<TQueryFnData, TError, TData, TQueryKey>,
  runtime: HostRuntimeStore,
  queryClient: QueryClient,
  onChange: () => void,
): () => void {
  const host = input.serverId ?? "";
  let stopQuery: (() => void) | null = null;
  let wasOnline: boolean | null = null;
  const sync = () => {
    const online = runtime.getSnapshot(host)?.connectionStatus === "online";
    if (online === wasOnline) return;
    wasOnline = online;
    stopQuery?.();
    stopQuery = null;
    if (online && input.enabled !== false) {
      const options = onHost(input, runtime, true);
      const { serverId: _serverId, read: _read, ...rest } = input;
      stopQuery = observeQuery(
        {
          ...rest,
          meta: options.meta,
          queryFn: options.queryFn as LocalQueryInput<
            TQueryFnData,
            TError,
            TData,
            TQueryKey
          >["queryFn"],
          enabled: true,
        } as LocalQueryInput<TQueryFnData, TError, TData, TQueryKey>,
        queryClient,
        onChange,
      );
    }
    onChange();
  };
  sync();
  const unsubscribeHost = runtime.subscribe(host, sync);
  return () => {
    unsubscribeHost();
    stopQuery?.();
  };
}

function onHost<TQueryFnData, TError, TData, TQueryKey extends QueryKey>(
  input: HostQueryInput<TQueryFnData, TError, TData, TQueryKey>,
  runtime: HostRuntimeStore,
  online: boolean,
): UseQueryOptions<TQueryFnData, TError, TData, TQueryKey> {
  const { serverId, read, enabled = true, ...options } = input;
  const host = serverId ?? "";
  const queryFn =
    read === skipToken
      ? skipToken
      : async (context: QueryFunctionContext<TQueryKey>) => {
          // Looked up per read, not captured: a reconnect may have replaced the client. A
          // `refetch()` runs even while disabled, so the host may be away.
          const client = runtime.getClient(host);
          const status = runtime.getSnapshot(host)?.connectionStatus;
          if (!client || status !== "online") {
            throw new Error(i18n.t("workspace.terminal.hostDisconnected"));
          }
          return read(client, context);
        };
  const shaped = withFreshness<TQueryFnData, TError, TData, TQueryKey>({
    ...options,
    meta: { ...options.meta, host },
    queryFn,
    enabled: enabled && online,
  } as LocalQueryInput<TQueryFnData, TError, TData, TQueryKey>);
  if (input.dataShape !== "list") return shaped;
  return {
    ...shaped,
    // Another host's rows must never stand in for this one's.
    placeholderData: (previous, previousQuery) =>
      previousQuery?.meta?.host === host ? previous : undefined,
  };
}
