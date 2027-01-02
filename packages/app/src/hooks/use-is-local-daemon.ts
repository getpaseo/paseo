import { useLocalQuery, type LocalQueryInput } from "@/data/query";
import { getDesktopDaemonStatus, shouldUseDesktopDaemon } from "@/desktop/daemon/desktop-daemon";

const DESKTOP_DAEMON_SERVER_ID_QUERY_KEY = ["desktop-daemon-server-id"] as const;

export type LocalDaemonServerIdState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "resolved"; serverId: string | null };

async function loadDesktopDaemonIdentity(): Promise<LocalDaemonServerIdState> {
  const status = await getDesktopDaemonStatus();
  const serverId = status.serverId.trim();
  if (serverId.length > 0) {
    return { status: "resolved", serverId };
  }
  // The desktop answers rather than rejects while it cannot name its daemon yet.
  if (status.status === "starting") {
    return { status: "loading" };
  }
  if (status.status === "errored") {
    return { status: "error" };
  }
  return { status: "resolved", serverId: null };
}

export function localDaemonServerIdQueryOptions(): LocalQueryInput<
  LocalDaemonServerIdState,
  Error,
  LocalDaemonServerIdState,
  typeof DESKTOP_DAEMON_SERVER_ID_QUERY_KEY
> {
  const isDesktopApp = shouldUseDesktopDaemon();

  return {
    queryKey: DESKTOP_DAEMON_SERVER_ID_QUERY_KEY,
    queryFn: loadDesktopDaemonIdentity,
    enabled: isDesktopApp,
    dataShape: "value",
    staleTimeMs: "untilInvalidated",
    gcTime: Infinity,
    refetchInterval: (activeQuery) => {
      const identity = activeQuery.state.data;
      return identity?.status === "resolved" && identity.serverId ? false : 1000;
    },
    refetchOnMount: false,
    retry: false,
  };
}

export function useLocalDaemonServerId(): string | null {
  const identity = useLocalDaemonServerIdState();
  return identity.status === "resolved" ? identity.serverId : null;
}

export function useLocalDaemonServerIdState(): LocalDaemonServerIdState {
  const query = useLocalQuery(localDaemonServerIdQueryOptions());
  return toLocalDaemonServerIdState(query);
}

export function toLocalDaemonServerIdState(query: {
  isError: boolean;
  data: LocalDaemonServerIdState | undefined;
}): LocalDaemonServerIdState {
  const isDesktopApp = shouldUseDesktopDaemon();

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

/** True once the local daemon is known and it is some other host; false while that is unknown. */
export function useIsConfirmedNotLocalDaemon(serverId: string): boolean {
  const identity = useLocalDaemonServerIdState();
  return identity.status === "resolved" && identity.serverId !== serverId.trim();
}
