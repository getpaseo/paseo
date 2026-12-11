// Install runtime polyfills before any other module evaluates. Keep this the first import.
// oxlint-disable-next-line import/no-unassigned-import -- Polyfills install on import.
import "./src/polyfills/install-early";
import { keepNativeSplash } from "./src/native-splash";
keepNativeSplash();

// Configure Unistyles before Expo Router pulls in any components using StyleSheet.
import "./src/styles/unistyles";
// oxlint-disable-next-line import/no-unassigned-import -- Preserve Expo's entry side effects.
import "@expo/metro-runtime";
// oxlint-disable-next-line import/no-unassigned-import -- Preserve Expo's entry side effects.
import "expo-router/build/fast-refresh";
import { renderRootComponent } from "expo-router/build/renderRootComponent";
import { startWatchdog } from "./src/watchdog";
import { RootApp } from "./src/root-app";

import { sweepOrphanedWorkspaceDrafts } from "./src/workspace-tabs/sweep-orphaned-drafts";
import { hydrateLastWorkspaceSelection } from "./src/stores/navigation-active-workspace-store";
import { queryClient } from "./src/data/query-client";
import { getHostRuntimeStore } from "./src/runtime/host-runtime";
import { useSessionStore } from "./src/stores/session-store";
import { pluginAudioOutput } from "./src/plugins/audio-output";
import { startPluginCatalogSync } from "./src/plugins/catalog-sync";
import { pluginExecutionApprovals } from "./src/plugins/execution-approval";
import { pluginListQueryKey } from "./src/plugins/plugin-list";
import { pluginRegistry } from "./src/plugins/registry";

startWatchdog();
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
});
void sweepOrphanedWorkspaceDrafts();
// Startup routing waits for the remembered workspace; start reading it before the first render.
void hydrateLastWorkspaceSelection();
renderRootComponent(RootApp);
