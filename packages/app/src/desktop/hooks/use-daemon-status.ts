import { useCallback, useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  desktopDaemonStatusQuery,
  recordDesktopDaemonStatus,
} from "@/desktop/daemon/daemon-status-query";
import {
  getDesktopDaemonLogs,
  shouldUseDesktopDaemon,
  type DesktopDaemonLogs,
  type DesktopDaemonStatus,
} from "@/desktop/daemon/desktop-daemon";
import { useDesktopIpcQueryErrorToast } from "@/desktop/hooks/desktop-ipc-error";

const DAEMON_LOGS_QUERY_KEY = ["desktop-daemon-logs"] as const;

export function useDaemonStatus() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const enabled = shouldUseDesktopDaemon();

  const reading = useQuery({
    ...desktopDaemonStatusQuery(queryClient),
    enabled,
    staleTime: 30_000,
    refetchOnMount: "always",
  });
  const logs = useQuery<DesktopDaemonLogs, Error>({
    queryKey: DAEMON_LOGS_QUERY_KEY,
    queryFn: getDesktopDaemonLogs,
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
    const { queryKey } = desktopDaemonStatusQuery(queryClient);
    void queryClient.invalidateQueries({ queryKey });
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
