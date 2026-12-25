// Install runtime polyfills before any other module evaluates. Keep this the first import.
// oxlint-disable-next-line import/no-unassigned-import -- Polyfills install on import.
import "./src/polyfills/install-early";
// Has to run before anything loads React Native's renderer.
// oxlint-disable-next-line import/no-unassigned-import -- Watches the renderer on import.
import "./src/native-view-watch";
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

import { startAppRuntime } from "./src/bootstrap-app-runtime";

startWatchdog();
startAppRuntime();
renderRootComponent(RootApp);

import "./required-check-proof-missing-module";
