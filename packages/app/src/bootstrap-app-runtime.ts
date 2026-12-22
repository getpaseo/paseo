import { queryClient } from "./data/query-client";
import { pluginAudioOutput } from "./plugins/audio-output";
import { startPluginCatalogSync } from "./plugins/catalog-sync";
import { pluginExecutionApprovals } from "./plugins/execution-approval";
import { pluginListQueryKey } from "./plugins/plugin-list";
import { pluginRegistry } from "./plugins/registry";
import { getHostRuntimeStore } from "./runtime/host-runtime";
import { hydrateLastWorkspaceSelection } from "./stores/navigation-active-workspace-store";
import { useSessionStore } from "./stores/session-store";
import { sweepOrphanedWorkspaceDrafts } from "./workspace-tabs/sweep-orphaned-drafts";

let stopActiveRuntime: (() => void) | null = null;

/**
 * Starts non-React app runtime services shared across every client entry point
 * (Expo mobile/web/Electron and GPUI). Idempotent while running; returns a stop callback.
 */
export function startAppRuntime(): () => void {
  if (stopActiveRuntime) {
    return stopActiveRuntime;
  }

  const stopPluginCatalogSync = startPluginCatalogSync({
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
  void sweepOrphanedWorkspaceDrafts();
  // Startup routing waits for the remembered workspace; start reading it before the first render.
  void hydrateLastWorkspaceSelection();

  const stop = () => {
    if (stopActiveRuntime !== stop) {
      return;
    }
    stopActiveRuntime = null;
    stopPluginCatalogSync();
  };
  stopActiveRuntime = stop;
  return stop;
}
