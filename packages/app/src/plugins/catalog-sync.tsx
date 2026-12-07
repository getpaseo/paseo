import { useVoiceAudioEngineOptional } from "@/contexts/voice-context";
import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useHostFeature, useHostFeatureAvailability } from "@/runtime/host-features";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { pluginExecutionApprovals } from "./execution-approval";
import { pluginListQueryKey } from "./plugin-list";
import { pluginRegistry } from "./registry";
import { syncPluginCatalog } from "./catalog-sync-model";

export function PluginCatalogSync({
  serverId,
  client,
}: {
  serverId: string;
  client: DaemonClient;
}) {
  const audio = useVoiceAudioEngineOptional();
  const connected = useHostRuntimeIsConnected(serverId);
  const supported = useHostFeatureAvailability(serverId, "plugins");
  const supportsProviderSnapshots = useHostFeature(serverId, "providersSnapshot");
  const pluginManagementSupported = useHostFeature(serverId, "pluginManagement");
  const queryClient = useQueryClient();

  useEffect(
    () =>
      syncPluginCatalog({
        serverId,
        client,
        audio,
        connected,
        supported,
        supportsProviderSnapshots,
        pluginManagementSupported,
        registry: pluginRegistry,
        approvals: pluginExecutionApprovals,
        onCatalogChanged: () => {
          void queryClient.invalidateQueries({ queryKey: pluginListQueryKey(serverId) });
        },
      }),
    [
      audio,
      client,
      connected,
      pluginManagementSupported,
      queryClient,
      serverId,
      supported,
      supportsProviderSnapshots,
    ],
  );

  useEffect(
    () => () => {
      pluginExecutionApprovals.clearHostPending(serverId);
      pluginRegistry.removeHost(serverId);
    },
    [serverId],
  );
  return null;
}
