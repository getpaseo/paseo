import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  desktopDaemonStatusQuery,
  type DesktopDaemonReading,
} from "@/desktop/daemon/daemon-status-query";
import {
  shouldStopDesktopDaemon,
  shouldUseDesktopDaemon,
  type DesktopDaemonStatus,
} from "@/desktop/daemon/desktop-daemon";

export type LocalDaemonServerIdState =
  | { status: "loading" }
  | { status: "error" }
  | {
      status: "resolved";
      serverId: string | null;
      /** The desktop runs the daemon it started. Null until read for a caller that asked afresh. */
      runsOwnedDaemon: boolean | null;
    };

/**
 * Which host is the desktop's own, and whether the desktop runs its daemon, from one reading of the
 * desktop's record. It reports a failed or unfinished lookup as a status with no id, which does not
 * mean there is no daemon. Nor does a stopped daemon report its id, so the `knownServerId` of an
 * earlier reading stands.
 */
export function readLocalDaemonIdentity(
  daemon: Pick<DesktopDaemonStatus, "serverId" | "status" | "ownedByDesktop">,
  knownServerId: string | null = null,
): LocalDaemonServerIdState {
  const serverId = daemon.serverId.trim() || knownServerId;
  if (daemon.status === "errored") return { status: "error" };
  if (daemon.status === "starting" && !serverId) return { status: "loading" };
  const runsOwnedDaemon = shouldStopDesktopDaemon(daemon);
  return { status: "resolved", serverId, runsOwnedDaemon };
}

function identityOf(reading: DesktopDaemonReading): LocalDaemonServerIdState {
  if (reading.failure !== null || !reading.status) return { status: "error" };
  return readLocalDaemonIdentity(reading.status, reading.knownServerId);
}

function namesLocalDaemon(reading: DesktopDaemonReading | undefined): boolean {
  if (!reading) return false;
  const identity = identityOf(reading);
  return identity.status === "resolved" && identity.serverId !== null;
}

function useLocalDaemonReading(input: { readAgain?: boolean } = {}) {
  const isDesktopApp = shouldUseDesktopDaemon();
  const queryClient = useQueryClient();

  return useQuery({
    ...desktopDaemonStatusQuery(queryClient),
    enabled: isDesktopApp,
    staleTime: Infinity,
    gcTime: Infinity,
    refetchInterval: ({ state }) => (namesLocalDaemon(state.data) ? false : 1000),
    refetchOnMount: input.readAgain ? "always" : false,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  });
}

export function useLocalDaemonServerId(): string | null {
  const isDesktopApp = shouldUseDesktopDaemon();
  const query = useLocalDaemonReading();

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
  input: { readAgain?: boolean } = {},
): LocalDaemonServerIdState {
  const isDesktopApp = shouldUseDesktopDaemon();
  const query = useLocalDaemonReading(input);

  if (!isDesktopApp) {
    return { status: "resolved", serverId: null, runsOwnedDaemon: false };
  }
  const identity: LocalDaemonServerIdState = query.data
    ? identityOf(query.data)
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
