import type { DaemonGetStatusResponse } from "@getpaseo/protocol/messages";
import { useCallback, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useFetchQuery } from "@/data/query";
import type { useHostRuntimeClient } from "@/runtime/host-runtime";

export type HostClient = NonNullable<ReturnType<typeof useHostRuntimeClient>>;
export type DaemonDeviceStatusPayload = DaemonGetStatusResponse["payload"];

export function daemonDeviceStatusQueryKey(serverId: string) {
  return ["daemon-device-status", serverId] as const;
}

export function useDaemonDeviceStatus(
  serverId: string,
  client: HostClient | null | undefined,
  enabled: boolean,
) {
  const queryClient = useQueryClient();
  const queryKey = useMemo(() => daemonDeviceStatusQueryKey(serverId), [serverId]);
  const fetchStatus = useCallback(async () => {
    if (!client) throw new Error("Host unavailable");
    return client.getDaemonStatus({ includeProviders: false });
  }, [client]);

  const query = useFetchQuery<DaemonDeviceStatusPayload>({
    queryKey,
    queryFn: fetchStatus,
    enabled: enabled && Boolean(client),
    // Tailscale and relay control state can change after the host starts; polling and returning to
    // the window pick it up.
    refetchInterval: 2_000,
    refetchOnWindowFocus: true,
    staleTimeMs: 0,
    dataShape: "value",
  });

  return { query, queryKey, queryClient, fetchStatus };
}
