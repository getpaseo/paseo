/* oxlint-disable import/no-unassigned-import -- Install globals before app modules evaluate. */
import "./bootstrap";
import "../src/styles/unistyles";
import React from "react";
import { AppRegistry, Platform } from "react-native";
import { Menu } from "@react-native-gpui/core/desktop";
import { UnistylesProvider } from "./adapters/unistyles";
import { installApplicationMenu } from "./application-menu";
import { RootApp } from "../src/root-app";
import { startAppRuntime } from "../src/bootstrap-app-runtime";

// The runtime's default menu would close the window on the close-tab shortcut.
void installApplicationMenu({ menu: Menu, os: Platform.OS });

startAppRuntime();

function GpuiRoot() {
  return React.createElement(UnistylesProvider, null, React.createElement(RootApp));
}

// GPUI owns the native surface. Keep Paseo's full router and providers, while
// leaving Expo's mobile registration and WebView-based dev overlay out.
AppRegistry.registerComponent("Paseo", () => GpuiRoot);
