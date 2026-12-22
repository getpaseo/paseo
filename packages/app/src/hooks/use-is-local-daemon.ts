import { useQuery } from "@tanstack/react-query";
import {
  getDesktopDaemonStatus,
  shouldUseDesktopDaemon,
  type DesktopDaemonStatus,
} from "@/desktop/daemon/desktop-daemon";

const DESKTOP_DAEMON_SERVER_ID_QUERY_KEY = ["desktop-daemon-server-id"] as const;

export type LocalDaemonServerIdState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "resolved"; serverId: string | null };

/**
 * Which host is the desktop's own, by the desktop's own record. It reports a failed or unfinished
 * lookup as a status with no id, which does not mean there is no daemon.
 */
export function readLocalDaemonIdentity(
  daemon: Pick<DesktopDaemonStatus, "serverId" | "status">,
): LocalDaemonServerIdState {
  const serverId = daemon.serverId.trim();
  if (daemon.status === "errored") return { status: "error" };
  if (daemon.status === "starting" && !serverId) return { status: "loading" };
  return { status: "resolved", serverId: serverId || null };
}

async function loadLocalDaemonIdentity(): Promise<LocalDaemonServerIdState> {
  return readLocalDaemonIdentity(await getDesktopDaemonStatus());
}

function useLocalDaemonServerIdQuery() {
  const isDesktopApp = shouldUseDesktopDaemon();

  return useQuery({
    queryKey: DESKTOP_DAEMON_SERVER_ID_QUERY_KEY,
    queryFn: loadLocalDaemonIdentity,
    enabled: isDesktopApp,
    staleTime: Infinity,
    gcTime: Infinity,
    refetchInterval: (activeQuery) => (readServerId(activeQuery.state.data) ? false : 1000),
    refetchOnMount: false,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    retry: false,
  });
}

function readServerId(identity: LocalDaemonServerIdState | undefined): string | null {
  return identity?.status === "resolved" ? identity.serverId : null;
}

export function useLocalDaemonServerId(): string | null {
  const isDesktopApp = shouldUseDesktopDaemon();
  const query = useLocalDaemonServerIdQuery();

  if (!isDesktopApp) {
    return null;
  }

  return readServerId(query.data);
}

export function useLocalDaemonServerIdState(): LocalDaemonServerIdState {
  const isDesktopApp = shouldUseDesktopDaemon();
  const query = useLocalDaemonServerIdQuery();

  if (!isDesktopApp) {
    return { status: "resolved", serverId: null };
  }
  if (query.isError) {
    return { status: "error" };
  }
  return query.data ?? { status: "loading" };
}

export function useIsLocalDaemon(serverId: string): boolean {
  const normalizedServerId = serverId.trim();
  const localServerId = useLocalDaemonServerId();

  if (localServerId === null || normalizedServerId.length === 0) {
    return false;
  }

  return localServerId === normalizedServerId;
}
