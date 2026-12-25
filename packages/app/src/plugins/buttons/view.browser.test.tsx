import React, { act, useCallback } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Pressable, Text } from "react-native";
import { PortalProvider } from "@gorhom/portal";
import { router } from "expo-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import type { PluginButtonContentProps } from "@getpaseo/plugin/client";
import { FloatingPanelPortalHost } from "@/components/ui/floating-panel-portal";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { installTestPlugins, type InstalledTestPlugins } from "@/plugins/testing";
import { buildHostAgentDetailRoute } from "@/utils/host-routes";
import { pluginRegistry } from "../registry";
import { pluginButtonStore } from "./store";
import { PluginHeaderButtons } from "./view";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const HOST = "host-a";
/** Registers nothing: the test adds the button, as a plugin does once it knows the workspace. */
const EMPTY_BUNDLE = `(function() {
  return { default: function() { return function() {}; } };
})`;

let plugins: InstalledTestPlugins;
let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  // App sources compile against the classic JSX runtime, which expects React on the global.
  vi.stubGlobal("React", React);
  await page.viewport(1280, 900);
  plugins = installTestPlugins([{ id: "buttons-plugin", clientBundle: EMPTY_BUNDLE }], HOST);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  plugins.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function OpenAgent({ navigation }: PluginButtonContentProps) {
  const handlePress = useCallback(
    () => navigation?.openAgent({ agentId: "agent-2" }),
    [navigation],
  );
  return (
    <Pressable accessibilityRole="button" onPress={handlePress}>
      <Text>Open agent</Text>
    </Pressable>
  );
}

it("passes navigation to a button's popover and closes it after navigating", async () => {
  const navigate = vi.spyOn(router, "navigate").mockImplementation(() => undefined);
  const installation = pluginRegistry.getSnapshot().find((plugin) => plugin.serverId === HOST)!;
  const button = pluginButtonStore.addHeaderButton(installation, {
    id: "details",
    workspaceId: "workspace-1",
    button: {
      title: "Details",
      icon: "Inbox",
      behavior: { kind: "popover", Content: OpenAgent },
    },
  });
  act(() =>
    root.render(
      <PortalProvider>
        <CoreRegistriesProvider>
          <ToastProvider>
            <PluginHeaderButtons serverId={HOST} workspaceId="workspace-1" />
            <FloatingPanelPortalHost />
          </ToastProvider>
        </CoreRegistriesProvider>
      </PortalProvider>,
    ),
  );
  await page.getByRole("button", { name: "Details" }).click();

  await page.getByRole("button", { name: "Open agent" }).click();

  expect(navigate).toHaveBeenCalledWith(buildHostAgentDetailRoute(HOST, "agent-2"));
  await expect.element(page.getByText("Open agent")).not.toBeInTheDocument();
  act(() => button.remove());
});
