import { queryClient } from "@/data/query-client";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { pluginAudioOutput } from "./audio-output";
import { startPluginCatalogSync } from "./catalog-sync";
import { pluginExecutionApprovals } from "./execution-approval";
import { pluginListQueryKey } from "./plugin-list";
import { pluginRegistry } from "./registry";

/** Starts the app-lifetime plugin catalog sync. Every app entry point calls this once. */
export function startAppPluginCatalogSync(): () => void {
  return startPluginCatalogSync({
    hosts: getHostRuntimeStore(),
    features: {
      get: (serverId) => useSessionStore.getState().sessions[serverId]?.serverInfo ?? null,
      subscribe: (listener) => useSessionStore.subscribe(listener),
    },
    audio: pluginAudioOutput,
    registry: pluginRegistry,
    approvals: pluginExecutionApprovals,
    onCatalogChanged: (serverId) => {
      void queryClient.invalidateQueries({ queryKey: pluginListQueryKey(serverId) });
    },
  });
}
