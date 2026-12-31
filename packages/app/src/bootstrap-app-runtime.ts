import { queryClient } from "./data/query-client";
import { shouldUseDesktopDaemon } from "./desktop/daemon/desktop-daemon";
import { loadDesktopSettings } from "./desktop/settings/desktop-settings";
import { DEVICE_KEYPAIR_MIGRATION_STORAGE_KEY } from "./devices/device-key-store";
import {
  createHostRuntimeBootstrapController,
  startHostRuntimeBootstrap,
} from "./navigation/host-runtime-bootstrap";
import { pluginAudioOutput } from "./plugins/audio-output";
import { startPluginCatalogSync } from "./plugins/catalog-sync";
import { createHostPluginClientBundleStore } from "./plugins/client-bundles";
import {
  loadCachedPluginCatalog,
  saveCachedPluginCatalog,
} from "./plugins/client-bundles/catalog-cache";
import { pluginExecutionApprovals } from "./plugins/execution-approval";
import { invalidateHostPlugins } from "./plugins/plugin-list";
import { pluginRegistry } from "./plugins/registry";
import { PROJECT_ICON_CACHE_STORAGE_KEY } from "./projects/icon-cache";
import { projectIconCacheUsesAsyncStorage } from "./projects/icon-cache-storage";
import { getDaemonStartService } from "./runtime/daemon-start-service";
import {
  getHostRuntimeStore,
  hasConfiguredLocalDaemonOverride,
  HOST_E2E_STORAGE_KEY,
  HOST_REGISTRY_STORAGE_KEY,
} from "./runtime/host-runtime";
import { startupAsyncStorage } from "./runtime/startup-storage";
import { LAST_WORKSPACE_SELECTION_STORAGE_KEY } from "./stores/last-workspace-selection";
import { hydrateLastWorkspaceSelection } from "./stores/navigation-active-workspace-store";
import { useSessionStore } from "./stores/session-store";
import {
  ORPHANED_WORKSPACE_DRAFTS_SWEPT_STORAGE_KEY,
  sweepOrphanedWorkspaceDrafts,
} from "./workspace-tabs/sweep-orphaned-drafts";

export interface AppRuntimeDeps {
  prefetchStartupStorage: () => () => void;
  startHostRuntimeBootstrap: () => Promise<void>;
  startPluginCatalogSync: () => () => void;
  sweepOrphanedWorkspaceDrafts: () => Promise<void>;
  hydrateLastWorkspaceSelection: () => Promise<void>;
}

export async function shouldStartBuiltInDaemon(): Promise<boolean> {
  if (!shouldUseDesktopDaemon()) {
    return false;
  }
  if (hasConfiguredLocalDaemonOverride()) {
    return false;
  }
  const settings = await loadDesktopSettings();
  return settings.daemon.manageBuiltInDaemon;
}

const appHostRuntimeBootstrap = createHostRuntimeBootstrapController(() => {
  const store = getHostRuntimeStore();
  const daemonStartService = getDaemonStartService({ store });
  return startHostRuntimeBootstrap({
    store,
    daemonStartService,
    shouldStartDaemon: shouldStartBuiltInDaemon,
  });
});

export function startAppHostRuntimeBootstrap(): Promise<void> {
  return appHostRuntimeBootstrap.start();
}

export function isWaitingForAppHostRuntimeBootstrap(): boolean {
  return appHostRuntimeBootstrap.isWaitingForHost();
}

export function subscribeAppHostRuntimeBootstrap(listener: () => void): () => void {
  return appHostRuntimeBootstrap.subscribe(listener);
}

const STARTUP_STORAGE_PREFETCH_KEYS = [
  HOST_REGISTRY_STORAGE_KEY,
  HOST_E2E_STORAGE_KEY,
  DEVICE_KEYPAIR_MIGRATION_STORAGE_KEY,
  LAST_WORKSPACE_SELECTION_STORAGE_KEY,
  ORPHANED_WORKSPACE_DRAFTS_SWEPT_STORAGE_KEY,
  ...(projectIconCacheUsesAsyncStorage ? [PROJECT_ICON_CACHE_STORAGE_KEY] : []),
] as const;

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

    const disposePrefetch = deps.prefetchStartupStorage();
    const stopPluginCatalogSync = deps.startPluginCatalogSync();
    const swept = deps.sweepOrphanedWorkspaceDrafts();
    // Startup routing waits for the remembered workspace and host registry; start reading both
    // before React mounts the first frame.
    const hydratedWorkspace = deps.hydrateLastWorkspaceSelection();
    const hostBootstrap = deps.startHostRuntimeBootstrap();
    void Promise.allSettled([swept, hydratedWorkspace, hostBootstrap]).finally(disposePrefetch);

    const stop = () => {
      if (stopActiveRuntime !== stop) {
        return;
      }
      stopActiveRuntime = null;
      disposePrefetch();
      stopPluginCatalogSync();
    };
    stopActiveRuntime = stop;
    return stop;
  }

  return { start };
}

const defaultRuntime = createAppRuntime({
  prefetchStartupStorage: () => startupAsyncStorage.prefetch(STARTUP_STORAGE_PREFETCH_KEYS),
  startHostRuntimeBootstrap: startAppHostRuntimeBootstrap,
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
      catalogCache: (serverId) => {
        const store = createHostPluginClientBundleStore(serverId);
        return {
          load: () => loadCachedPluginCatalog(store),
          save: (catalog) => saveCachedPluginCatalog(store, catalog),
        };
      },
      onCatalogChanged: (serverId) => invalidateHostPlugins(queryClient, serverId),
    }),
  sweepOrphanedWorkspaceDrafts,
  hydrateLastWorkspaceSelection,
});

export function startAppRuntime(): () => void {
  return defaultRuntime.start();
}
