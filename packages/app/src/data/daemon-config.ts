import type { QueryClient } from "@tanstack/react-query";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { MutableDaemonConfig, MutableDaemonConfigPatch } from "@getpaseo/protocol/messages";

export function daemonConfigQueryKey(serverId: string | null) {
  return ["daemon-config", serverId] as const;
}

/** Writes a config patch to the host and puts the config it answers with into the cache. */
export async function patchDaemonConfig(input: {
  client: Pick<DaemonClient, "patchDaemonConfig">;
  queryClient: QueryClient;
  serverId: string | null;
  patch: MutableDaemonConfigPatch;
}): Promise<MutableDaemonConfig> {
  const result = await input.client.patchDaemonConfig(input.patch);
  input.queryClient.setQueryData(daemonConfigQueryKey(input.serverId), result.config);
  return result.config;
}
