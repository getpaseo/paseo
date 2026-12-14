/* oxlint-disable import/no-unassigned-import -- Install globals before app modules evaluate. */
import "./bootstrap";
import "../src/styles/unistyles";
import React from "react";
import { AppRegistry } from "react-native";
import { UnistylesProvider } from "./adapters/unistyles";
import { RootApp } from "../src/root-app";
import { startAppPluginCatalogSync } from "../src/plugins/start-app-catalog-sync";
import { hydrateLastWorkspaceSelection } from "../src/stores/navigation-active-workspace-store";

// Without this nothing fetches the plugin catalog or queues execution approvals (index.ts does it for Expo).
startAppPluginCatalogSync();
// Startup routing waits for the remembered workspace; start reading it before the first render.
void hydrateLastWorkspaceSelection();

function GpuiRoot() {
  return React.createElement(UnistylesProvider, null, React.createElement(RootApp));
}

// GPUI owns the native surface. Keep Paseo's full router and providers, while
// leaving Expo's mobile registration and WebView-based dev overlay out.
AppRegistry.registerComponent("Paseo", () => GpuiRoot);
