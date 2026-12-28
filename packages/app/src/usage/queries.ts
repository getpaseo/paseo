import { useTranslation } from "react-i18next";
import { supportsUsageReports, type DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useCallback, useEffect, useMemo } from "react";
import { UsageReportChangedStatusPayloadSchema } from "@getpaseo/protocol/messages";
import {
  useMutation,
  useQueryClient,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { useShallow } from "zustand/shallow";
import { useHostQuery, type HostQueryInput } from "@/data/host-query";
import { useAppSettings } from "@/hooks/use-settings";
import { useHostFeature } from "@/runtime/host-features";
import {
  getHostRuntimeStore,
  useHostRuntimeClient,
  useHostRuntimeConnectionStatuses,
  useHostsOnFirstConnection,
  useHostRuntimeIsConnected,
  useHosts,
} from "@/runtime/host-runtime";
import { useSessionStore, type SessionState } from "@/stores/session-store";
import { useUsageSetting } from "./setting";
import { usageCopy } from "./copy";
import {
  acknowledgeDeferredRefresh,
  applyPushedReport,
  markUsageRefreshFailure,
  nextUsagePollDelayMs,
  replaceReport,
  resolveAgentUsageView,
  resolveUsageRefresh,
  resolveUsageView,
  settleReports,
  type UsageHost,
  type UsageQueryState,
  type AgentUsageView,
  type UsageRefresh,
  upsertReport,
} from "./model";
import { usageReportsOn } from "./preferences";
import type { UsageReportEntry, UsageView } from "./types";

// The daemon caches each report for five minutes, so re-reading it is cheap.
// An explicit refresh passes `forceRefresh` to bypass that cache.
const REPORTS_STALE_TIME_MS = 60_000;
const REPORTS_REFETCH_INTERVAL_MS = 5 * 60_000;
// A failed report is asked for again this often; the daemon backs its own retries off from 30s.
const FAILED_REPORTS_REFETCH_INTERVAL_MS = 60_000;

/** Every report list of a host: its own and each agent's. */
function hostUsageQueryKey(serverId: string) {
  return ["usage", serverId] as const;
}

/**
 * A host's own reports. The key differs only by host, so it is read with `dataShape: "value"`:
 * a list shape keeps the previous key's data while the next one loads, which would show one host's
 * reports as another's.
 */
function usageReportsQueryKey(serverId: string) {
  return [...hostUsageQueryKey(serverId), "reports"] as const;
}

function agentUsageQueryKey(serverId: string, agentId: string, usageScopeKey: string | undefined) {
  return [...hostUsageQueryKey(serverId), "agent", agentId, usageScopeKey ?? null] as const;
}

function useAgentUsageScopeKey(serverId: string, agentId: string | undefined) {
  return useSessionStore((state) =>
    agentId === undefined
      ? undefined
      : state.sessions[serverId]?.agents.get(agentId)?.usageScopeKey,
  );
}

function requireClient(serverId: string) {
  const client = getHostRuntimeStore().getClient(serverId);
  if (!client) throw new Error(usageCopy.clientUnavailable);
  return client;
}

/**
 * Lists a host's reports, or one agent's, writing each into `queryKey` as it streams in so a slow
 * source never holds back the others. The finished list then replaces the streamed one, dropping
 * any report the host no longer has, but never a report refreshed while the list streamed.
 */
async function streamReports(input: {
  client: DaemonClient;
  queryClient: QueryClient;
  queryKey: QueryKey;
  agentId?: string;
  forceRefresh?: boolean;
  /** Once aborted, reports still on their way are dropped instead of written. */
  signal?: AbortSignal;
}): Promise<UsageReportEntry[]> {
  const { client, queryClient, queryKey, agentId, forceRefresh = false, signal } = input;
  const { reports } = await client.listUsageReports({ agentId, forceRefresh }, (report) => {
    if (signal?.aborted) return;
    const entry = forceRefresh ? acknowledgeDeferredRefresh(report) : report;
    // A streamed report is not a loaded list: `dataUpdatedAt` stays where the last finished list
    // set it, 0 before the first, so the sidebar knows the first list is still loading.
    const { dataUpdatedAt = 0 } = queryClient.getQueryState(queryKey) ?? {};
    queryClient.setQueryData<UsageReportEntry[]>(
      queryKey,
      (current) => upsertReport(current, entry),
      { updatedAt: dataUpdatedAt },
    );
  });
  const normalized = forceRefresh ? reports.map(acknowledgeDeferredRefresh) : reports;
  return settleReports(queryClient.getQueryData<UsageReportEntry[]>(queryKey), normalized);
}

async function listReports(
  client: DaemonClient,
  queryClient: QueryClient,
  serverId: string,
  forceRefresh = false,
): Promise<UsageReportEntry[]> {
  const queryKey = usageReportsQueryKey(serverId);
  const attempted = queryClient.getQueryData<UsageReportEntry[]>(queryKey) ?? [];
  try {
    return await streamReports({ client, queryClient, queryKey, forceRefresh });
  } catch (error) {
    recordUsageRefreshFailure(queryClient, queryKey, attempted);
    throw error;
  }
}

function recordUsageRefreshFailure(
  queryClient: QueryClient,
  queryKey: QueryKey,
  attempted: readonly UsageReportEntry[],
): void {
  const { dataUpdatedAt } = queryClient.getQueryState(queryKey) ?? {};
  queryClient.setQueryData<UsageReportEntry[]>(
    queryKey,
    (current) => markUsageRefreshFailure(current, attempted),
    { updatedAt: dataUpdatedAt },
  );
}

async function getReport(
  serverId: string,
  reportId: string,
  forceRefresh = false,
  agentId?: string,
): Promise<UsageReportEntry | null> {
  return (
    (
      await requireClient(serverId).listUsageReports(
        agentId === undefined ? { reportIds: [reportId], forceRefresh } : { agentId, forceRefresh },
      )
    ).reports.find((report) => report.id === reportId) ?? null
  );
}

/**
 * Applies the reports a host updates on its own (from live Claude or Codex rate-limit telemetry)
 * to every usage list of that host showing the account, so they move without a poll.
 */
function useLiveUsageReports(serverId: string | null, enabled: boolean): void {
  const queryClient = useQueryClient();
  const client = useHostRuntimeClient(serverId ?? "");
  const connected = useHostRuntimeIsConnected(serverId ?? "");
  // COMPAT(usageReportUpdates): added in v0.18.2, remove gate after 2027-05-27.
  // Older hosts reject the event name, so subscribe only once the host advertises it.
  const supported = useHostFeature(serverId, "usageReportUpdates");
  useEffect(() => {
    if (!serverId || !client || !connected || !supported || !enabled) return;
    const feed = client.observeEvents(["status.usage_report_changed"]);
    feed.subscribe({
      snapshot: () => {},
      update: (message) => {
        if (message.type !== "status") return;
        const parsed = UsageReportChangedStatusPayloadSchema.safeParse(message.payload);
        if (!parsed.success) return;
        for (const query of queryClient
          .getQueryCache()
          .findAll({ queryKey: hostUsageQueryKey(serverId) })) {
          const current = query.state.data as UsageReportEntry[] | undefined;
          const next = applyPushedReport(current, parsed.data.report);
          if (!next || next === current) continue;
          // Preserve `dataUpdatedAt` so pushing one source never postpones the poll schedule
          // (or failed-report retry) of other sources in the same list.
          queryClient.setQueryData<UsageReportEntry[]>(query.queryKey, next, {
            updatedAt: query.state.dataUpdatedAt,
          });
        }
      },
    });
    return () => {
      void feed
        .release()
        .catch((error) => console.warn("[Usage] Failed to release the usage report feed", error));
    };
  }, [client, connected, enabled, queryClient, serverId, supported]);
}

function pollDelay(query: {
  state: { data: UsageReportEntry[] | undefined; dataUpdatedAt: number; errorUpdatedAt: number };
}): number {
  return nextUsagePollDelayMs({
    reports: query.state.data,
    updatedAt: Math.max(query.state.dataUpdatedAt, query.state.errorUpdatedAt),
    now: Date.now(),
    intervalMs: REPORTS_REFETCH_INTERVAL_MS,
    errorIntervalMs: FAILED_REPORTS_REFETCH_INTERVAL_MS,
  });
}

function supportsUsage(session: SessionState | undefined): boolean {
  return supportsUsageReports(session?.serverInfo?.features);
}

async function refreshReports(queryClient: QueryClient, serverId: string): Promise<void> {
  await queryClient.fetchQuery({
    queryKey: usageReportsQueryKey(serverId),
    queryFn: () => listReports(requireClient(serverId), queryClient, serverId, true),
    staleTime: 0,
  });
}

function toQueryState(query: {
  data: UsageReportEntry[] | undefined;
  error: unknown;
  isFetching: boolean;
}): UsageQueryState {
  return { data: query.data, error: query.error, isFetching: query.isFetching };
}

/**
 * A host's own reports: the one read behind the settings page and the sidebar, which share a cache
 * entry and differ only in when they ask.
 */
function useHostReportsQuery(
  serverId: string | null,
  timing: Pick<
    HostQueryInput<
      UsageReportEntry[],
      Error,
      UsageReportEntry[],
      ReturnType<typeof usageReportsQueryKey>
    >,
    "enabled" | "refetchOnMount" | "refetchInterval"
  >,
) {
  const queryClient = useQueryClient();
  const host = serverId ?? "";
  return useHostQuery({
    ...timing,
    serverId,
    queryKey: usageReportsQueryKey(host),
    read: (client) => listReports(client, queryClient, host),
    dataShape: "value",
    staleTimeMs: REPORTS_STALE_TIME_MS,
  });
}

/** Usage reports for one host, as shown on its settings page. */
export function useHostUsage(serverId: string): { view: UsageView; refresh: () => void } {
  const setting = useUsageSetting(serverId);
  const queryClient = useQueryClient();
  const isConnected = useHostRuntimeIsConnected(serverId);
  const isSupported = useSessionStore((state) => supportsUsage(state.sessions[serverId]));
  const query = useHostReportsQuery(serverId, { enabled: isSupported && setting.enabled });
  useLiveUsageReports(serverId, isConnected && isSupported && setting.enabled);
  const mutation = useMutation({
    mutationKey: [...usageReportsQueryKey(serverId), "refresh"],
    mutationFn: (hostId: string) => refreshReports(queryClient, hostId),
  });
  const { mutate, variables } = mutation;
  const refresh = useCallback(() => mutate(serverId), [mutate, serverId]);
  const { t } = useTranslation();
  const hostLabel = useHosts().find((host) => host.serverId === serverId)?.label ?? serverId;
  const view = resolveUsageView(
    {
      hostLabel,
      enabled: setting.ready ? setting.enabled : undefined,
      isConnected,
      supportsUsage: isSupported,
      query: toQueryState(query),
      refreshState: variables === serverId ? resolveUsageRefresh(mutation) : "idle",
    },
    t,
  );
  return { view, refresh };
}

const NO_REPORTS: UsageReportEntry[] = [];

interface UsageHostReportsInput {
  serverId: string | null;
  shouldPoll?: boolean;
}

/**
 * A host's reports, with periodic refresh enabled only by the visible sidebar summary. The last
 * list stays while the host is away. `settled` turns true once a report list has finished loading
 * or failed, or there is none to load, which includes a host that is away.
 */
export function useUsageHostReports({ serverId, shouldPoll = false }: UsageHostReportsInput): {
  reports: UsageReportEntry[];
  settled: boolean;
} {
  const setting = useUsageSetting(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId ?? "");
  const query = useHostReportsQuery(serverId, {
    enabled: setting.enabled,
    // Respect `staleTimeMs` instead of the `"always"` default so hiding and
    // reopening the sidebar does not trigger an extra fetch or reset `dataUpdatedAt`, and do not
    // refetch stale cached reports when an inactive offscreen drawer warms up on idle.
    refetchOnMount: shouldPoll,
    // Re-read after every update of the reports, so the next poll is due five minutes after the
    // last one landed, however often the summary was hidden in between.
    refetchInterval: shouldPoll ? pollDelay : false,
  });
  useLiveUsageReports(serverId, setting.enabled);
  if (serverId === null || !setting.ready) {
    return { reports: NO_REPORTS, settled: serverId === null };
  }
  if (!setting.enabled) return { reports: NO_REPORTS, settled: true };
  return {
    reports: query.data ?? NO_REPORTS,
    settled: !isConnected || query.dataUpdatedAt > 0 || query.errorUpdatedAt > 0,
  };
}

/**
 * The reports of the account an agent runs under, as its meter's tooltip or sheet shows them.
 * Fetched while either is mounted, so only while it is open. Kept in the cache between opens, so
 * the first frame of a reopen shows them while its own request refreshes them.
 */
export function useAgentUsage(serverId: string, agentId: string): AgentUsageView {
  const queryClient = useQueryClient();
  const isConnected = useHostRuntimeIsConnected(serverId);
  const canReport = useHostReportsUsage(serverId);
  const usageScopeKey = useAgentUsageScopeKey(serverId, agentId);
  const queryKey = agentUsageQueryKey(serverId, agentId, usageScopeKey);
  const query = useHostQuery({
    serverId,
    queryKey,
    // Consuming the signal cancels the request when the details close, so a report still on its
    // way cannot land under a scope the agent has since left.
    read: (client, { signal }) => streamReports({ client, queryClient, queryKey, agentId, signal }),
    enabled: canReport,
    // Another agent's reports never stand in while this one's load.
    dataShape: "value",
    // COMPAT(agentUsageScopeKey): added in v0.15.4, remove after 2027-05-09. Without the key,
    // an agent resumed under another login keeps its query, so its reports die with the details.
    gcTime: usageScopeKey === undefined ? 0 : Infinity,
    // The daemon's errors (an unknown agent) do not heal on retry, and reopening the details
    // fetches again; retrying would hold the loading sentence for seconds instead.
    retry: false,
    staleTimeMs: REPORTS_STALE_TIME_MS,
  });
  useLiveUsageReports(serverId, isConnected && canReport);
  const { t } = useTranslation();
  const { settings } = useAppSettings();
  const data = useMemo(
    () => (query.data ? usageReportsOn(query.data, settings.usage) : undefined),
    [query.data, settings.usage],
  );
  return resolveAgentUsageView(
    { canReport, isConnected, query: { data, error: query.error, isFetching: query.isFetching } },
    t,
  );
}

/** Whether a host reports usage (even while transiently away), read without fetching anything. */
export function useHostReportsUsage(serverId: string): boolean {
  const isSupported = useSessionStore((state) => supportsUsage(state.sessions[serverId]));
  const setting = useUsageSetting(serverId);
  return isSupported && setting.enabled;
}

/** Every host with whether it is connected and reports usage, in host order. */
export function useUsageHosts(): UsageHost[] {
  const hosts = useHosts();
  const serverIds = useMemo(() => hosts.map((host) => host.serverId), [hosts]);
  const connectionStatuses = useHostRuntimeConnectionStatuses(serverIds);
  const firstConnecting = useHostsOnFirstConnection(serverIds);
  const supportedServerIds = useSessionStore(
    useShallow((state) => serverIds.filter((serverId) => supportsUsage(state.sessions[serverId]))),
  );
  const informedServerIds = useSessionStore(
    useShallow((state) => serverIds.filter((serverId) => state.sessions[serverId]?.serverInfo)),
  );
  return useMemo(
    () =>
      hosts.map((host) => {
        const status = connectionStatuses.get(host.serverId);
        const isConnected = status === "online";
        return {
          serverId: host.serverId,
          label: host.label,
          isConnected,
          isConnecting:
            firstConnecting.has(host.serverId) ||
            (isConnected && !informedServerIds.includes(host.serverId)),
          supportsUsage: supportedServerIds.includes(host.serverId),
        };
      }),
    [connectionStatuses, firstConnecting, hosts, informedServerIds, supportedServerIds],
  );
}

/**
 * Refreshes a host report, or the agent's session reports. The result replaces the card
 * in the requesting view. Host and agent views can use different logins of the same account.
 */
export function useReportRefresh(
  serverId: string,
  entry: UsageReportEntry,
  agentId?: string,
): { refresh: () => void; refreshState: UsageRefresh } {
  const queryClient = useQueryClient();
  const usageScopeKey = useAgentUsageScopeKey(serverId, agentId);
  const queryKey =
    agentId === undefined
      ? usageReportsQueryKey(serverId)
      : agentUsageQueryKey(serverId, agentId, usageScopeKey);
  const mutation = useMutation({
    mutationKey: [...queryKey, "refresh", entry.id],
    mutationFn: (attempted: UsageReportEntry) => getReport(serverId, attempted.id, true, agentId),
    onSuccess: (report, attempted) => {
      const next = report ? acknowledgeDeferredRefresh(report) : null;
      queryClient.setQueryData<UsageReportEntry[]>(queryKey, (reports) =>
        reports ? replaceReport(reports, attempted.id, next) : reports,
      );
    },
    onError: (_error, attempted) => recordUsageRefreshFailure(queryClient, queryKey, [attempted]),
  });
  const { mutate } = mutation;
  const refresh = useCallback(() => mutate(entry), [mutate, entry]);
  return { refresh, refreshState: resolveUsageRefresh(mutation) };
}
