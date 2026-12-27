import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { hostStatusQueryKey } from "@/data/host-connectivity";
import { useHostQuery } from "@/data/host-query";
import { useHostRuntimeClient } from "@/runtime/host-runtime";

/** What a host answers about its connections. One answer serves every reader of the same host. */
export type HostStatus = Awaited<ReturnType<DaemonClient["getDaemonStatus"]>>;

function readHostStatus(client: DaemonClient): Promise<HostStatus> {
  return client.getDaemonStatus({ includeProviders: false });
}

/** Settles quickly after a change, so the Relay row says Connected soon after it is true. */
function pollIntervalMs(status: HostStatus | undefined): number {
  const relayState = status?.relay?.state;
  return relayState === "connecting" || relayState === "reconnecting" ? 500 : 2_000;
}

interface HostStatusInput<Part> {
  serverId: string;
  /** Picks the part this reader shows. A stable function, which throws when the host left it out. */
  select: (status: HostStatus) => Part;
}

/** Part of the host's status, read once and again when the daemon's config changes. */
export function useHostStatus<Part>({
  serverId,
  select,
  enabled,
}: HostStatusInput<Part> & { enabled: boolean }) {
  return useHostQuery({
    serverId,
    queryKey: hostStatusQueryKey(serverId),
    read: readHostStatus,
    select,
    enabled,
    staleTimeMs: 0,
    dataShape: "value",
    retry: 1,
  });
}

/**
 * Part of a host status that changes on its own, such as Tailscale starting or the relay dropping:
 * polled while on screen, read again on returning to the window, and `refresh` for reading it by
 * hand. Rows on the same page share each read.
 */
export function useLiveHostStatus<Part>({ serverId, select }: HostStatusInput<Part>) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const queryClient = useQueryClient();
  const queryKey = hostStatusQueryKey(serverId);
  const query = useHostQuery({
    serverId,
    queryKey,
    read: readHostStatus,
    select,
    refetchInterval: ({ state }) => pollIntervalMs(state.data),
    refetchOnWindowFocus: true,
    staleTimeMs: 0,
    dataShape: "value",
    retry: 1,
  });
  const refresh = useMutation({
    mutationFn: async () => {
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      await queryClient.cancelQueries({ queryKey });
      return readHostStatus(client);
    },
    onSuccess: (status) => queryClient.setQueryData(queryKey, status),
  });
  return { query, refresh };
}

/**
 * Runs a change on the host and puts the status it answers with in front of every reader at once.
 * A read already on its way is dropped, since it could say what was true before the change.
 */
export function useChangeHostStatus(serverId: string) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const queryClient = useQueryClient();
  return useCallback(
    async <Result>(
      change: (client: DaemonClient) => Promise<Result>,
      changedStatus: (result: Result) => Partial<HostStatus>,
    ): Promise<Result> => {
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      const queryKey = hostStatusQueryKey(serverId);
      await queryClient.cancelQueries({ queryKey });
      const result = await change(client);
      queryClient.setQueryData<HostStatus>(
        queryKey,
        (status) => status && { ...status, ...changedStatus(result) },
      );
      return result;
    },
    [client, queryClient, serverId, t],
  );
}
