import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { router } from "expo-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { installTestPlugins, type InstalledTestPlugins } from "@/plugins/testing";
import { useSessionStore } from "@/stores/session-store";
import { seedSessionHosts } from "@/test/seed-session";
import { buildHostAgentDetailRoute } from "@/utils/host-routes";
import { PluginSettingsContent } from "./index";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const HOST = "host-a";
const CLIENT_BUNDLE = `(function(require) {
  const React = require("react");
  const { Pressable, Text } = require("react-native");
  function Preferences({ navigation }) {
    return React.createElement(
      Pressable,
      { accessibilityRole: "button", onPress: () => navigation.openAgent({ agentId: "agent-1" }) },
      React.createElement(Text, null, "Open agent"),
    );
  }
  return { default: function(plugin) {
    plugin.addSettingsScreen({ id: "prefs", title: "Prefs", icon: "Settings", Component: Preferences });
    return function() {};
  }};
})`;

let plugins: InstalledTestPlugins;
let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  // App sources compile against the classic JSX runtime, which expects React on the global.
  vi.stubGlobal("React", React);
  seedSessionHosts([HOST]);
  await vi.waitFor(() => expect(useSessionStore.getState().sessions[HOST]).toBeDefined());
  useSessionStore.getState().updateSessionServerInfo(HOST, {
    serverId: HOST,
    hostname: HOST,
    version: "0.20.3",
    features: { plugins: true, pluginSettings: true },
  });
  plugins = installTestPlugins([{ id: "settings-plugin", clientBundle: CLIENT_BUNDLE }], HOST);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  plugins.clear();
  seedSessionHosts([]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("passes navigation to the settings screen", async () => {
  const navigate = vi.spyOn(router, "navigate").mockImplementation(() => undefined);
  act(() =>
    root.render(
      <PluginSettingsContent
        serverId={HOST}
        pluginId="settings-plugin"
        screenId="prefs"
        onSelectScreen={vi.fn()}
      />,
    ),
  );

  await page.getByRole("button", { name: "Open agent" }).click();

  expect(navigate).toHaveBeenCalledWith(buildHostAgentDetailRoute(HOST, "agent-1"));
});
