/* oxlint-disable import/no-unassigned-import -- Install globals before app modules evaluate. */
import "./adapters/intl";
import "../src/polyfills/install-early";
import "../src/styles/unistyles";
import { AppRegistry } from "react-native";
import { RootApp } from "../src/root-app";
import { hydrateLastWorkspaceSelection } from "../src/stores/navigation-active-workspace-store";

// Startup routing waits for the remembered workspace; start reading it before the first render.
void hydrateLastWorkspaceSelection();

// GPUI owns the native surface. Keep Paseo's full router and providers, while
// leaving Expo's mobile registration and WebView-based dev overlay out.
AppRegistry.registerComponent("Paseo", () => RootApp);
