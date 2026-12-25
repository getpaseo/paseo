import React from "react";
import { router } from "expo-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { openTestPluginScreen, type TestPluginScreen } from "@/plugins/testing-screen";
import { buildHostAgentDetailRoute } from "@/utils/host-routes";
import { PluginHeaderButtons } from "./view";

const HOST = "host-a";
const CLIENT_BUNDLE = `(function(require) {
  const React = require("react");
  const { Pressable, Text } = require("react-native");
  function Details({ navigation }) {
    return React.createElement(
      Pressable,
      { accessibilityRole: "button", onPress: () => navigation.openAgent({ agentId: "agent-2" }) },
      React.createElement(Text, null, "Open agent"),
    );
  }
  return { default: function(plugin) {
    plugin.addHeaderButton({
      id: "details",
      workspaceId: "workspace-1",
      button: { title: "Details", icon: "Inbox", behavior: { kind: "popover", Content: Details } },
    });
    return function() {};
  }};
})`;

let screen: TestPluginScreen;

beforeEach(async () => {
  screen = await openTestPluginScreen({ id: "buttons-plugin", clientBundle: CLIENT_BUNDLE }, HOST);
});

afterEach(() => {
  screen.close();
  vi.restoreAllMocks();
});

it("passes navigation to a button's popover and closes it after navigating", async () => {
  const navigate = vi.spyOn(router, "navigate").mockImplementation(() => undefined);
  screen.render(<PluginHeaderButtons serverId={HOST} workspaceId="workspace-1" />);
  await page.getByRole("button", { name: "Details" }).click();

  await page.getByRole("button", { name: "Open agent" }).click();

  expect(navigate).toHaveBeenCalledWith(buildHostAgentDetailRoute(HOST, "agent-2"));
  await expect.element(page.getByText("Open agent")).not.toBeInTheDocument();
});
