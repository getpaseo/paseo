import { useMemo } from "react";
import { useShallow } from "zustand/shallow";
import { useHostQueries } from "@/data/host-query";
import { useHostRuntimeConnectionStatuses, useHosts } from "@/runtime/host-runtime";
import {
  aggregateSchedules,
  hostSchedulesQueryKey,
  readHostSchedules,
  type AggregatedScheduleList,
} from "@/schedules/aggregated-schedules";

export type {
  AggregateLoadState,
  AggregatedSchedule,
  ScheduleHostWarning,
} from "@/schedules/aggregated-schedules";

export interface UseSchedulesResult extends AggregatedScheduleList {
  refetch: () => void;
}

/** Every host's schedules, read again each time a screen opens. */
export function useSchedules(): UseSchedulesResult {
  return useScheduleList(useHosts(), { staleTimeMs: 5_000, refetchOnMount: "always" });
}

/**
 * One host's schedules, used as the fallback for hosts that do not advertise
 * `features.liveHeartbeats`.
 */
export function useHostSchedules(
  serverId: string,
  options: { enabled?: boolean } = {},
): UseSchedulesResult {
  const enabled = options.enabled ?? true;
  const hosts = useHosts();
  const host = useMemo(
    () => (enabled ? hosts.filter((entry) => entry.serverId === serverId) : []),
    [enabled, hosts, serverId],
  );
  return useScheduleList(host, { staleTimeMs: 60_000, refetchOnMount: true });
}

function useScheduleList(
  hosts: ReturnType<typeof useHosts>,
  freshness: { staleTimeMs: number; refetchOnMount: true | "always" },
): UseSchedulesResult {
  const serverIds = useMemo(() => hosts.map((host) => host.serverId), [hosts]);
  const statuses = useHostRuntimeConnectionStatuses(serverIds);
  const queries = useHostQueries(
    serverIds.map((serverId) => ({
      serverId,
      queryKey: hostSchedulesQueryKey(serverId),
      read: readHostSchedules,
      dataShape: "value" as const,
      retry: 1,
      ...freshness,
    })),
  );
  // Compared entry by entry, so the merged list keeps its identity until a host's answer changes.
  const answers = useShallow((values: (typeof queries)[number]["data"][]) => values)(
    queries.map((query) => query.data),
  );
  const failures = useShallow((values: boolean[]) => values)(queries.map((query) => query.isError));
  const list = useMemo(
    () =>
      aggregateSchedules(
        hosts.map(({ serverId, label }, index) => ({
          serverId,
          serverName: label,
          connectionStatus: statuses.get(serverId) ?? "connecting",
          schedules: answers[index],
          failed: failures[index] === true,
        })),
      ),
    [answers, failures, hosts, statuses],
  );

  return {
    ...list,
    refetch: () => {
      // `refetch()` asks even a host that is away.
      for (const [index, query] of queries.entries()) {
        if (statuses.get(serverIds[index]!) === "online") void query.refetch();
      }
    },
  };
}
