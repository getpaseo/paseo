import React, { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { PortalProvider } from "@gorhom/portal";
import { router } from "expo-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { FloatingPanelPortalHost } from "@/components/ui/floating-panel-portal";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { installTestPlugins, type InstalledTestPlugins } from "@/plugins/testing";
import { buildHostAgentDetailRoute } from "@/utils/host-routes";
import { pluginRegistry } from "../registry";
import { groupPluginSidebarItems } from "../sidebar-groups";
import { PluginSidebarItem } from "./index";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const HOST = "host-a";
/** A sidebar's width, which leaves the item's popover room to open beside it. */
const SIDEBAR_STYLE = { width: 340 } as const;
const CLIENT_BUNDLE = `(function(require) {
  const React = require("react");
  const { Pressable, Text, View } = require("react-native");
  function button(label, onPress) {
    return React.createElement(
      Pressable,
      { accessibilityRole: "button", onPress },
      React.createElement(Text, null, label),
    );
  }
  function Popover({ navigation }) {
    return button("Open agent from popover", () => navigation.openAgent({ agentId: "from-popover" }));
  }
  function Item({ navigation, openPopover }) {
    return React.createElement(
      View,
      null,
      button("Open agent from item", () => navigation.openAgent({ agentId: "from-item" })),
      button("Show popover", () => openPopover(Popover)),
    );
  }
  return { default: function(plugin) {
    plugin.addSidebarHeaderItem({ id: "nav", title: "Navigate", Component: Item });
    return function() {};
  }};
})`;

let plugins: InstalledTestPlugins;
let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  // App sources compile against the classic JSX runtime, which expects React on the global.
  vi.stubGlobal("React", React);
  await page.viewport(1280, 900);
  plugins = installTestPlugins([{ id: "sidebar-plugin", clientBundle: CLIENT_BUNDLE }], HOST);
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

it("passes navigation to an item and its popover, dismissing what covers the destination", async () => {
  const navigate = vi.spyOn(router, "navigate").mockImplementation(() => undefined);
  const beforeNavigate = vi.fn();
  const [group] = groupPluginSidebarItems(pluginRegistry.getSnapshot(), "header");
  // The item draws no kit row, so its popover anchors to what the sidebar gives it.
  const sidebar = createRef<View>();
  act(() =>
    root.render(
      <PortalProvider>
        <CoreRegistriesProvider>
          <ToastProvider>
            <View ref={sidebar} style={SIDEBAR_STYLE}>
              <PluginSidebarItem
                group={group!}
                section="header"
                fallbackAnchorRef={sidebar}
                onBeforeNavigate={beforeNavigate}
              />
            </View>
            <FloatingPanelPortalHost />
          </ToastProvider>
        </CoreRegistriesProvider>
      </PortalProvider>,
    ),
  );

  await page.getByRole("button", { name: "Open agent from item" }).click();

  expect(navigate).toHaveBeenLastCalledWith(buildHostAgentDetailRoute(HOST, "from-item"));
  expect(beforeNavigate).toHaveBeenCalledTimes(1);

  await page.getByRole("button", { name: "Show popover" }).click();
  await page.getByRole("button", { name: "Open agent from popover" }).click();

  expect(navigate).toHaveBeenLastCalledWith(buildHostAgentDetailRoute(HOST, "from-popover"));
  expect(beforeNavigate).toHaveBeenCalledTimes(2);
  await expect.element(page.getByText("Open agent from popover")).not.toBeInTheDocument();
});
