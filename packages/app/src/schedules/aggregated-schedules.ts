import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ScheduleSummary } from "@getpaseo/protocol/schedule/types";

export const schedulesQueryBaseKey = ["schedules"] as const;

/** A list's key names its hosts right after the base: `["schedules", "host-a|host-b", …]`. */
export function isScheduleListForHost(queryKey: readonly unknown[], serverId: string): boolean {
  const [base, hosts] = queryKey;
  return base === schedulesQueryBaseKey[0] && String(hosts).split("|").includes(serverId);
}

export const ALL_SCHEDULE_HOSTS_FAILED_MESSAGE = "No connected hosts could load schedules";

export interface ScheduleHostInput {
  serverId: string;
  serverName: string;
}

export interface ScheduleRuntimeSnapshot {
  connectionStatus: string;
}

export interface ScheduleRuntime {
  getClient(serverId: string): Pick<DaemonClient, "scheduleList"> | null;
  getSnapshot(serverId: string): ScheduleRuntimeSnapshot | null | undefined;
}

/** A schedule tagged with the host it came from, so the flat list can render a
 * per-row host label and scope mutations without host sections. */
export interface AggregatedSchedule extends ScheduleSummary {
  serverId: string;
  serverName: string;
}

export interface ScheduleHostWarning extends ScheduleHostInput {
  reason: "connecting" | "request-failed";
}

export interface FetchAggregatedSchedulesConnectingResult {
  status: "connecting";
}

export interface FetchAggregatedSchedulesResult {
  status: "loaded";
  data: AggregatedSchedule[];
  hostWarnings: ScheduleHostWarning[];
}

export type FetchAggregatedSchedulesState =
  | FetchAggregatedSchedulesConnectingResult
  | FetchAggregatedSchedulesResult;

export type AggregateLoadState<T> =
  | { status: "connecting" }
  | { status: "loading" }
  | { status: "loaded"; data: T[] };

export interface FetchAggregatedSchedulesInput {
  hosts: readonly ScheduleHostInput[];
  runtime: ScheduleRuntime;
}

/**
 * Fetch schedules across connected hosts and merge them into one flat list.
 * Connectivity is checked here at execution time, so explicit query refreshes
 * pick up the currently connected host set.
 *
 * Offline hosts are skipped. Hosts that are still connecting or fail to load
 * schedules contribute warnings. If every request fails, the screen shows
 * a full error instead.
 */
export async function fetchAggregatedSchedules(
  input: FetchAggregatedSchedulesInput,
): Promise<FetchAggregatedSchedulesState> {
  const hasSettlingHost = input.hosts.some((host) =>
    isScheduleHostConnectionSettling(input.runtime.getSnapshot(host.serverId)),
  );
  const hasAskableHost = input.hosts.some((host) => {
    const snapshot = input.runtime.getSnapshot(host.serverId);
    return snapshot?.connectionStatus === "online" && input.runtime.getClient(host.serverId);
  });

  if (!hasAskableHost && hasSettlingHost) {
    return { status: "connecting" };
  }

  const schedules: AggregatedSchedule[] = [];
  const hostWarnings: ScheduleHostWarning[] = [];
  let connectedAttempts = 0;
  let failedAttempts = 0;

  await Promise.all(
    input.hosts.map(async (host) => {
      const snapshot = input.runtime.getSnapshot(host.serverId);
      const isOnline = snapshot?.connectionStatus === "online";
      const client = input.runtime.getClient(host.serverId);
      if (!client || !isOnline) {
        if (isScheduleHostConnectionSettling(snapshot)) {
          hostWarnings.push({ ...host, reason: "connecting" });
        }
        return;
      }
      connectedAttempts += 1;
      try {
        const payload = await client.scheduleList();
        if (payload.error) {
          throw new Error(payload.error);
        }
        for (const schedule of payload.schedules) {
          schedules.push({ ...schedule, serverId: host.serverId, serverName: host.serverName });
        }
      } catch {
        failedAttempts += 1;
        hostWarnings.push({ ...host, reason: "request-failed" });
      }
    }),
  );

  if (connectedAttempts > 0 && failedAttempts === connectedAttempts) {
    throw new Error(ALL_SCHEDULE_HOSTS_FAILED_MESSAGE);
  }

  return { status: "loaded", data: schedules, hostWarnings };
}

function isScheduleHostConnectionSettling(
  snapshot: ScheduleRuntimeSnapshot | null | undefined,
): boolean {
  if (!snapshot) {
    return true;
  }
  return snapshot.connectionStatus === "connecting" || snapshot.connectionStatus === "idle";
}
