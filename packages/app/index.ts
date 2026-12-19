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
import { startAppPluginCatalogSync } from "./src/plugins/start-app-catalog-sync";

startWatchdog();
startAppPluginCatalogSync();
void sweepOrphanedWorkspaceDrafts();
// Startup routing waits for the remembered workspace; start reading it before the first render.
void hydrateLastWorkspaceSelection();
renderRootComponent(RootApp);
