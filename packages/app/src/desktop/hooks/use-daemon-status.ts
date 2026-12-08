import { useCallback } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  getDesktopDaemonLogs,
  getDesktopDaemonStatus,
  shouldUseDesktopDaemon,
  type DesktopDaemonStatus,
} from "@/desktop/daemon/desktop-daemon";
import { useDesktopIpcQueryErrorToast } from "@/desktop/hooks/desktop-ipc-error";
import { withDesktopReadDeadline } from "@/desktop/hooks/desktop-read-deadline";

const DAEMON_STATUS_QUERY_KEY = ["desktopDaemonStatus"] as const;
const DAEMON_LOGS_QUERY_KEY = ["desktopDaemonLogs"] as const;

export function useDaemonStatus() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: DAEMON_STATUS_QUERY_KEY,
    enabled: shouldUseDesktopDaemon(),
    staleTime: 30_000,
    refetchOnMount: "always",
    retry: false,
    queryFn: () => withDesktopReadDeadline(getDesktopDaemonStatus),
  });
  useDesktopIpcQueryErrorToast({
    error: query.error,
    message: t("desktop.daemon.loadFailed"),
    logLabel: "[DesktopDaemon] Failed to load daemon status",
  });

  const setStatus = useCallback(
    (status: DesktopDaemonStatus) => {
      queryClient.setQueryData(DAEMON_STATUS_QUERY_KEY, status);
    },
    [queryClient],
  );

  const refetch = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: DAEMON_STATUS_QUERY_KEY });
  }, [queryClient]);

  return {
    status: query.data ?? null,
    isLoading: query.isLoading,
    error: query.error,
    setStatus,
    refetch,
  };
}

export function useDaemonLogs() {
  return useQuery({
    queryKey: DAEMON_LOGS_QUERY_KEY,
    enabled: shouldUseDesktopDaemon(),
    staleTime: 30_000,
    retry: false,
    queryFn: () => withDesktopReadDeadline(getDesktopDaemonLogs),
  });
}
