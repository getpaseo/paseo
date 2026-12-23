import { useCallback, useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  DESKTOP_DAEMON_STATUS_QUERY_KEY,
  desktopDaemonStatusQuery,
  recordDesktopDaemonStatus,
} from "@/desktop/daemon/daemon-status-query";
import {
  getDesktopDaemonLogs,
  getDesktopDaemonStatus,
  shouldUseDesktopDaemon,
  type DesktopDaemonLogs,
  type DesktopDaemonStatus,
} from "@/desktop/daemon/desktop-daemon";
import { useDesktopIpcQueryErrorToast } from "@/desktop/hooks/desktop-ipc-error";

const DAEMON_LOGS_QUERY_KEY = ["desktop-daemon-logs"] as const;

/** What the desktop app answers about its daemon. */
export interface DesktopDaemonSource {
  /** False outside the desktop app, where there is nothing to ask. */
  isAvailable(): boolean;
  readStatus(): Promise<DesktopDaemonStatus>;
  readLogs(): Promise<DesktopDaemonLogs>;
}

const DESKTOP_APP: DesktopDaemonSource = {
  isAvailable: shouldUseDesktopDaemon,
  readStatus: getDesktopDaemonStatus,
  readLogs: getDesktopDaemonLogs,
};

export function useDaemonStatus(source: DesktopDaemonSource = DESKTOP_APP) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const enabled = source.isAvailable();

  const reading = useQuery({
    ...desktopDaemonStatusQuery(queryClient, source.readStatus),
    enabled,
    staleTime: 30_000,
    refetchOnMount: "always",
  });
  const logs = useQuery<DesktopDaemonLogs, Error>({
    queryKey: DAEMON_LOGS_QUERY_KEY,
    queryFn: source.readLogs,
    enabled,
    staleTime: 30_000,
    refetchOnMount: "always",
    retry: false,
  });
  const failure = reading.data?.failure ?? logs.error?.message ?? null;
  // One error per way of failing, so a read that keeps failing is reported once.
  const error = useMemo(() => (failure === null ? null : new Error(failure)), [failure]);
  useDesktopIpcQueryErrorToast({
    error,
    message: t("desktop.daemon.loadFailed"),
    logLabel: "[DesktopDaemon] Failed to load daemon status",
  });

  const setStatus = useCallback(
    (status: DesktopDaemonStatus) => recordDesktopDaemonStatus(queryClient, status),
    [queryClient],
  );

  const refetch = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: DESKTOP_DAEMON_STATUS_QUERY_KEY });
    void queryClient.invalidateQueries({ queryKey: DAEMON_LOGS_QUERY_KEY });
  }, [queryClient]);

  const status = reading.data?.status ?? null;
  return {
    data: status && logs.data ? { status, logs: logs.data } : null,
    isLoading: reading.isLoading || logs.isLoading,
    error: failure,
    setStatus,
    refetch,
  };
}
