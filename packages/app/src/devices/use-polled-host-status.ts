import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useMutation, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useHostQuery } from "@/data/host-query";
import { useHostRuntimeClient } from "@/runtime/host-runtime";

/**
 * A host status that changes on its own, such as Tailscale starting or the relay dropping: polled
 * while on screen, read again on returning to the window, and `refresh` for reading it by hand.
 */
export function usePolledHostStatus<Status>({
  serverId,
  queryKey,
  read,
  pollIntervalMs,
}: {
  serverId: string;
  queryKey: QueryKey;
  read: (client: DaemonClient) => Promise<Status>;
  pollIntervalMs: (status: Status | undefined) => number;
}) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const queryClient = useQueryClient();
  const query = useHostQuery<Status>({
    serverId,
    queryKey,
    read,
    refetchInterval: ({ state }) => pollIntervalMs(state.data),
    refetchOnWindowFocus: true,
    staleTimeMs: 0,
    dataShape: "value",
  });
  const refresh = useMutation({
    mutationFn: async () => {
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      await queryClient.cancelQueries({ queryKey });
      return read(client);
    },
    onSuccess: (status) => queryClient.setQueryData(queryKey, status),
  });
  return { query, refresh };
}
