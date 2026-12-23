import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  getDesktopDaemonStatus,
  shouldUseDesktopDaemon,
  type DesktopDaemonStatus,
} from "@/desktop/daemon/desktop-daemon";

const DESKTOP_DAEMON_SERVER_ID_QUERY_KEY = ["desktop-daemon-server-id"] as const;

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
  const runsOwnedDaemon = daemon.ownedByDesktop && daemon.status !== "stopped";
  return { status: "resolved", serverId, runsOwnedDaemon };
}

export function localDaemonIdentityQuery(
  queryClient: QueryClient,
  readStatus: () => Promise<Parameters<typeof readLocalDaemonIdentity>[0]> = getDesktopDaemonStatus,
) {
  return {
    queryKey: DESKTOP_DAEMON_SERVER_ID_QUERY_KEY,
    queryFn: async () => {
      const known = queryClient.getQueryData<LocalDaemonServerIdState>(
        DESKTOP_DAEMON_SERVER_ID_QUERY_KEY,
      );
      const identity = readLocalDaemonIdentity(await readStatus(), readServerId(known));
      // Thrown, so the last good reading stays and a failed one does not forget which host is ours.
      if (identity.status === "error") throw new Error("Desktop daemon status is unavailable");
      return identity;
    },
  };
}

function useLocalDaemonServerIdQuery(input: { readAgain?: boolean } = {}) {
  const isDesktopApp = shouldUseDesktopDaemon();
  const queryClient = useQueryClient();

  return useQuery({
    ...localDaemonIdentityQuery(queryClient),
    enabled: isDesktopApp,
    staleTime: Infinity,
    gcTime: Infinity,
    refetchInterval: ({ state }) =>
      state.status !== "error" && readServerId(state.data) ? false : 1000,
    refetchOnMount: input.readAgain ? "always" : false,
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

/**
 * `readAgain` reads the daemon again for this caller, for an action that depends on what the daemon
 * is doing now. The id it already knows stands meanwhile.
 */
export function useLocalDaemonServerIdState(
  input: { readAgain?: boolean } = {},
): LocalDaemonServerIdState {
  const isDesktopApp = shouldUseDesktopDaemon();
  const query = useLocalDaemonServerIdQuery(input);

  if (!isDesktopApp) {
    return { status: "resolved", serverId: null, runsOwnedDaemon: false };
  }
  if (query.isError) {
    return { status: "error" };
  }
  const identity = query.data ?? { status: "loading" };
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
