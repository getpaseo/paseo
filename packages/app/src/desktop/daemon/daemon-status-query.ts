import type { QueryClient } from "@tanstack/react-query";
import {
  getDesktopDaemonStatus,
  shouldUseDesktopDaemon,
  type DesktopDaemonStatus,
} from "./desktop-daemon";

export const DESKTOP_DAEMON_STATUS_QUERY_KEY = ["desktop-daemon-status"] as const;

/**
 * The latest reading of the desktop's daemon, shared by everything that asks about it. A failed read
 * is part of the reading, so failing the same way again is not news to anyone watching.
 */
export interface DesktopDaemonReading {
  /** The last status the desktop reported. Null until it has. */
  status: DesktopDaemonStatus | null;
  /** Why the latest read failed, or null when it did not. */
  failure: string | null;
  /** A stopped or failed daemon reports no id, so the last one reported stands. */
  knownServerId: string | null;
}

/** Where the daemon's status is read from. */
export interface DaemonStatusSource {
  /** False outside the desktop app, where there is nothing to ask. */
  isAvailable(): boolean;
  readStatus(): Promise<DesktopDaemonStatus>;
}

export const DESKTOP_APP_STATUS: DaemonStatusSource = {
  isAvailable: shouldUseDesktopDaemon,
  readStatus: getDesktopDaemonStatus,
};

function readingOf(
  status: DesktopDaemonStatus,
  previous: DesktopDaemonReading | undefined,
): DesktopDaemonReading {
  const knownServerId = status.serverId.trim() || (previous?.knownServerId ?? null);
  return { status, failure: null, knownServerId };
}

function failedReading(
  error: unknown,
  previous: DesktopDaemonReading | undefined,
): DesktopDaemonReading {
  return {
    status: previous?.status ?? null,
    failure: error instanceof Error ? error.message : String(error),
    knownServerId: previous?.knownServerId ?? null,
  };
}

export function desktopDaemonStatusQuery(
  queryClient: QueryClient,
  readStatus: () => Promise<DesktopDaemonStatus> = getDesktopDaemonStatus,
) {
  const previous = () =>
    queryClient.getQueryData<DesktopDaemonReading>(DESKTOP_DAEMON_STATUS_QUERY_KEY);
  return {
    queryKey: DESKTOP_DAEMON_STATUS_QUERY_KEY,
    queryFn: async (): Promise<DesktopDaemonReading> => {
      try {
        const status = await readStatus();
        return readingOf(status, previous());
      } catch (error) {
        return failedReading(error, previous());
      }
    },
    retry: false,
  };
}

/** Records what starting or stopping the daemon returned, over any older read still on its way. */
export function recordDesktopDaemonStatus(
  queryClient: QueryClient,
  status: DesktopDaemonStatus,
): void {
  void queryClient.cancelQueries({ queryKey: DESKTOP_DAEMON_STATUS_QUERY_KEY });
  queryClient.setQueryData<DesktopDaemonReading>(DESKTOP_DAEMON_STATUS_QUERY_KEY, (previous) =>
    readingOf(status, previous),
  );
}
