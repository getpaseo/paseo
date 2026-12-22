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

export interface AppRuntimeDeps {
  startPluginCatalogSync: () => () => void;
  sweepOrphanedWorkspaceDrafts: () => Promise<void>;
  hydrateLastWorkspaceSelection: () => Promise<void>;
}

/**
 * Builds an idempotent starter for the non-React app runtime services shared across
 * every client entry point (Expo mobile/web/Electron and GPUI).
 */
export function createAppRuntime(deps: AppRuntimeDeps): { start: () => () => void } {
  let stopActiveRuntime: (() => void) | null = null;

  function start(): () => void {
    if (stopActiveRuntime) {
      return stopActiveRuntime;
    }

    const stopPluginCatalogSync = deps.startPluginCatalogSync();
    void deps.sweepOrphanedWorkspaceDrafts();
    // Startup routing waits for the remembered workspace; start reading it before the first render.
    void deps.hydrateLastWorkspaceSelection();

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

  return { start };
}

const defaultRuntime = createAppRuntime({
  startPluginCatalogSync: () =>
    startPluginCatalogSync({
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
    }),
  sweepOrphanedWorkspaceDrafts,
  hydrateLastWorkspaceSelection,
});

export function startAppRuntime(): () => void {
  return defaultRuntime.start();
}
