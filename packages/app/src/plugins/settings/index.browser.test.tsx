import React from "react";
import { router } from "expo-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { openTestPluginScreen, type TestPluginScreen } from "@/plugins/testing-screen";
import { useSessionStore } from "@/stores/session-store";
import { seedSessionHosts } from "@/test/seed-session";
import { buildHostAgentDetailRoute } from "@/utils/host-routes";
import { PluginSettingsContent } from "./index";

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

let screen: TestPluginScreen;

beforeEach(async () => {
  seedSessionHosts([HOST]);
  await vi.waitFor(() => expect(useSessionStore.getState().sessions[HOST]).toBeDefined());
  useSessionStore.getState().updateSessionServerInfo(HOST, {
    serverId: HOST,
    hostname: HOST,
    version: "0.20.3",
    features: { plugins: true, pluginSettings: true },
  });
  screen = await openTestPluginScreen({ id: "settings-plugin", clientBundle: CLIENT_BUNDLE }, HOST);
});

afterEach(() => {
  screen.close();
  seedSessionHosts([]);
  vi.restoreAllMocks();
});

it("passes navigation to the settings screen", async () => {
  const navigate = vi.spyOn(router, "navigate").mockImplementation(() => undefined);
  screen.render(
    <PluginSettingsContent
      serverId={HOST}
      pluginId="settings-plugin"
      screenId="prefs"
      onSelectScreen={vi.fn()}
    />,
  );

  await page.getByRole("button", { name: "Open agent" }).click();

  expect(navigate).toHaveBeenCalledWith(buildHostAgentDetailRoute(HOST, "agent-1"));
});
