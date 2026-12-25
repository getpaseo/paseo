import React, { createRef } from "react";
import { View } from "react-native";
import { router } from "expo-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { TestNavigationRouter } from "@/navigation/route-location/testing";
import { openTestPluginScreen, type TestPluginScreen } from "@/plugins/testing-screen";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { seedSessionHosts, seedSessionWorkspaces } from "@/test/seed-session";
import { buildHostAgentDetailRoute } from "@/utils/host-routes";
import { pluginRegistry } from "../registry";
import { groupPluginSidebarItems } from "../sidebar-groups";
import { PluginSidebarItem } from "./index";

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
  const { Markdown } = require("@getpaseo/plugin/client/ui");
  function fileLink(label) {
    return React.createElement(Markdown, { workspace: "ws-a" }, "[" + label + "](src/index.ts)");
  }
  function Popover({ navigation }) {
    return React.createElement(
      View,
      null,
      button("Open agent from popover", () => navigation.openAgent({ agentId: "from-popover" })),
      fileLink("file from popover"),
    );
  }
  function Item({ navigation, openPopover }) {
    return React.createElement(
      View,
      null,
      button("Open agent from item", () => navigation.openAgent({ agentId: "from-item" })),
      button("Show popover", () => openPopover(Popover)),
      fileLink("file from item"),
    );
  }
  return { default: function(plugin) {
    plugin.addSidebarHeaderItem({ id: "nav", title: "Navigate", Component: Item });
    return function() {};
  }};
})`;

let screen: TestPluginScreen;

beforeEach(async () => {
  screen = await openTestPluginScreen({ id: "sidebar-plugin", clientBundle: CLIENT_BUNDLE }, HOST);
});

afterEach(() => {
  screen.close();
  vi.restoreAllMocks();
});

it("passes navigation to an item and its popover, dismissing what covers the destination", async () => {
  const navigate = vi.spyOn(router, "navigate").mockImplementation(() => undefined);
  const beforeNavigate = vi.fn();
  const [group] = groupPluginSidebarItems(pluginRegistry.getSnapshot(), "header");
  // The item draws no kit row, so its popover anchors to what the sidebar gives it.
  const sidebar = createRef<View>();
  screen.render(
    <View ref={sidebar} style={SIDEBAR_STYLE}>
      <PluginSidebarItem
        group={group!}
        section="header"
        fallbackAnchorRef={sidebar}
        onBeforeNavigate={beforeNavigate}
      />
    </View>,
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

const WORKSPACE: WorkspaceDescriptor = {
  createdAt: null,
  lastUserMessageAt: null,
  id: "ws-a",
  projectId: "project-a",
  projectDisplayName: "a",
  projectRootPath: "/repo/a",
  workspaceDirectory: "/repo/a",
  projectKind: "git",
  workspaceKind: "local_checkout",
  name: "a",
  status: "done",
  statusEnteredAt: null,
  archivingAt: null,
  diffStat: null,
  scripts: [],
};

it("dismisses what covers the workspace when a Markdown file link opens in it", async () => {
  seedSessionHosts([HOST]);
  await vi.waitFor(() => expect(useSessionStore.getState().sessions[HOST]).toBeDefined());
  seedSessionWorkspaces(HOST, new Map([[WORKSPACE.id, WORKSPACE]]));
  const beforeNavigate = vi.fn();
  const showWorkspace = vi.fn<(selection: ActiveWorkspaceSelection) => void>();
  const [group] = groupPluginSidebarItems(pluginRegistry.getSnapshot(), "header");
  const sidebar = createRef<View>();
  screen.render(
    <TestNavigationRouter onCommitActiveWorkspace={showWorkspace}>
      <View ref={sidebar} style={SIDEBAR_STYLE}>
        <PluginSidebarItem
          group={group!}
          section="header"
          fallbackAnchorRef={sidebar}
          onBeforeNavigate={beforeNavigate}
        />
      </View>
    </TestNavigationRouter>,
  );

  await page.getByRole("link", { name: "file from item" }).click();

  await vi.waitFor(() =>
    expect(showWorkspace).toHaveBeenLastCalledWith({ serverId: HOST, workspaceId: WORKSPACE.id }),
  );
  expect(beforeNavigate).toHaveBeenCalledTimes(1);

  await page.getByRole("button", { name: "Show popover" }).click();
  await page.getByRole("link", { name: "file from popover" }).click();

  await vi.waitFor(() => expect(beforeNavigate).toHaveBeenCalledTimes(2));
  await expect.element(page.getByText("file from popover")).not.toBeInTheDocument();
});
