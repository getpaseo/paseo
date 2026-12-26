import { useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocalQuery } from "@/data/query";
import { useTranslation } from "react-i18next";
import {
  getDesktopDaemonLogs,
  getDesktopDaemonStatus,
  shouldUseDesktopDaemon,
  type DesktopDaemonLogs,
  type DesktopDaemonStatus,
} from "@/desktop/daemon/desktop-daemon";
import { useDesktopIpcQueryErrorToast } from "@/desktop/hooks/desktop-ipc-error";

const DAEMON_STATUS_QUERY_KEY = ["desktopDaemonStatus"] as const;

interface DaemonStatusData {
  status: DesktopDaemonStatus;
  logs: DesktopDaemonLogs;
}

export function useDaemonStatus() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const enabled = shouldUseDesktopDaemon();

  const query = useLocalQuery<DaemonStatusData, Error>({
    queryKey: DAEMON_STATUS_QUERY_KEY,
    enabled,
    dataShape: "value",
    staleTimeMs: 30_000,
    refetchOnMount: "always",
    retry: false,
    queryFn: async () => {
      const [status, logs] = await Promise.all([getDesktopDaemonStatus(), getDesktopDaemonLogs()]);
      return { status, logs };
    },
  });
  useDesktopIpcQueryErrorToast({
    error: query.error,
    message: t("desktop.daemon.loadFailed"),
    logLabel: "[DesktopDaemon] Failed to load daemon status",
  });

  const setStatus = useCallback(
    (status: DesktopDaemonStatus) => {
      queryClient.setQueryData<DaemonStatusData>(DAEMON_STATUS_QUERY_KEY, (prev) =>
        prev ? { ...prev, status } : undefined,
      );
    },
    [queryClient],
  );

  const refetch = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: DAEMON_STATUS_QUERY_KEY });
  }, [queryClient]);

  return {
    data: query.data ?? null,
    isLoading: query.isLoading,
    error: query.error instanceof Error ? query.error.message : null,
    setStatus,
    refetch,
  };
}
