import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { DaemonRelayStatus } from "@getpaseo/protocol/messages";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { relayStatusQueryKey } from "@/data/host-connectivity";
import { useHostQuery } from "@/data/host-query";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { usePolledHostStatus } from "./use-polled-host-status";

async function readRelayStatus(client: DaemonClient): Promise<DaemonRelayStatus> {
  const { relay } = await client.getDaemonStatus({ includeProviders: false });
  if (!relay) throw new Error("Host did not report Relay status");
  return relay;
}

/** The host's relay status, read once and again when the daemon's config changes. */
export function useRelayStatus(serverId: string, enabled: boolean) {
  return useHostQuery({
    serverId,
    queryKey: relayStatusQueryKey(serverId),
    read: readRelayStatus,
    enabled,
    staleTimeMs: 0,
    dataShape: "value",
  });
}

/** Settles quickly after a change, so the row says Connected soon after it is true. */
function relayPollIntervalMs(status: DaemonRelayStatus | undefined): number {
  return status?.state === "connecting" || status?.state === "reconnecting" ? 500 : 2_000;
}

/** The same status followed live, for the row that shows it. */
export function useLiveRelayStatus(serverId: string) {
  return usePolledHostStatus({
    serverId,
    queryKey: relayStatusQueryKey(serverId),
    read: readRelayStatus,
    pollIntervalMs: relayPollIntervalMs,
  });
}

export interface RelayChange {
  enabled: boolean;
  /** The user has seen who the change disconnects. */
  confirmed: boolean;
}

/** Turns Relay on or off. Every reader of the status sees the host's answer at once. */
export function useSetRelayEnabled(serverId: string) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const queryClient = useQueryClient();
  return useCallback(
    async (change: RelayChange) => {
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      const queryKey = relayStatusQueryKey(serverId);
      await queryClient.cancelQueries({ queryKey });
      const result = await client.setRelayConfig(change);
      queryClient.setQueryData(queryKey, result.relay);
      return result;
    },
    [client, queryClient, serverId, t],
  );
}
