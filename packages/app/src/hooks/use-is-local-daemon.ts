import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  DESKTOP_APP_STATUS,
  desktopDaemonStatusQuery,
  type DaemonStatusSource,
  type DesktopDaemonReading,
} from "@/desktop/daemon/daemon-status-query";
import { shouldStopDesktopDaemon } from "@/desktop/daemon/desktop-daemon";

export type LocalDaemonServerIdState =
  | { status: "loading" }
  | { status: "error" }
  | {
      status: "resolved";
      serverId: string | null;
      /**
       * The desktop runs the daemon it started. Null when the latest read failed, or has not
       * answered a caller that asked afresh.
       */
      runsOwnedDaemon: boolean | null;
    };

/**
 * Which host is the desktop's own, and whether the desktop runs its daemon, from one reading of the
 * desktop's record. A failed read keeps the id already known and says nothing about the daemon.
 * Without a known id, a failed or unfinished lookup does not mean there is no daemon.
 */
export function readLocalDaemonIdentity(reading: DesktopDaemonReading): LocalDaemonServerIdState {
  const { status, failure, knownServerId: serverId } = reading;
  if (failure !== null || !status || status.status === "errored") {
    if (!serverId) return { status: "error" };
    return { status: "resolved", serverId, runsOwnedDaemon: null };
  }
  if (status.status === "starting" && !serverId) return { status: "loading" };
  return { status: "resolved", serverId, runsOwnedDaemon: shouldStopDesktopDaemon(status) };
}

function namesLocalDaemon(reading: DesktopDaemonReading | undefined): boolean {
  if (!reading) return false;
  const identity = readLocalDaemonIdentity(reading);
  return identity.status === "resolved" && identity.serverId !== null;
}

interface LocalDaemonReadingInput {
  readAgain?: boolean;
  source?: DaemonStatusSource;
}

function useLocalDaemonReading({
  readAgain,
  source = DESKTOP_APP_STATUS,
}: LocalDaemonReadingInput) {
  const isDesktopApp = source.isAvailable();
  const queryClient = useQueryClient();

  return useQuery({
    ...desktopDaemonStatusQuery(queryClient, source.readStatus),
    enabled: isDesktopApp,
    staleTime: Infinity,
    gcTime: Infinity,
    refetchInterval: ({ state }) => (namesLocalDaemon(state.data) ? false : 1000),
    refetchOnMount: readAgain ? "always" : false,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  });
}

export function useLocalDaemonServerId(): string | null {
  const isDesktopApp = DESKTOP_APP_STATUS.isAvailable();
  const query = useLocalDaemonReading({});

  if (!isDesktopApp) {
    return null;
  }

  return query.data?.knownServerId ?? null;
}

/**
 * `readAgain` reads the daemon again for this caller, for an action that depends on what the daemon
 * is doing now. The id it already knows stands meanwhile.
 */
export function useLocalDaemonServerIdState(
  input: LocalDaemonReadingInput = {},
): LocalDaemonServerIdState {
  const isDesktopApp = (input.source ?? DESKTOP_APP_STATUS).isAvailable();
  const query = useLocalDaemonReading(input);

  if (!isDesktopApp) {
    return { status: "resolved", serverId: null, runsOwnedDaemon: false };
  }
  const identity: LocalDaemonServerIdState = query.data
    ? readLocalDaemonIdentity(query.data)
    : { status: "loading" };
  if (input.readAgain && !query.isFetchedAfterMount && identity.status === "resolved") {
    return { ...identity, runsOwnedDaemon: null };
  }
  return identity;
}

export function useIsLocalDaemon(serverId: string): boolean {
  const normalizedServerId = serverId.trim();
  const localServerId = useLocalDaemonServerId();

  if (localServerId === null || normalizedServerId.length === 0) {
    return false;
  }

  return localServerId === normalizedServerId;
}
