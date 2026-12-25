import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ToastProvider } from "@/contexts/toast-context";
import { catalogFixture } from "@/plugins/catalog-fixture";
import { pluginExecutionApprovals } from "@/plugins/execution-approval";
import { pluginRegistry } from "@/plugins/registry";
import { useSessionStore } from "@/stores/session-store";
import { seedSessionHosts } from "@/test/seed-session";
import {
  PluginPageSettingsCards,
  usePluginPageSettings,
  type PluginPageSubject,
} from "./page-settings";
import { findPlugin, hostPlugins, type PluginHost } from "./plugin-hosts";
import { copyOf, listedPlugin, pluginHost } from "./plugin-hosts.fixtures";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const PLUGIN_ID = "acme/notes";
const LISTING: PluginPageSubject = { kind: "listing", listingId: PLUGIN_ID };
const laptop = pluginHost("laptop", [copyOf(listedPlugin(PLUGIN_ID))]);
const desk = pluginHost("desk", [copyOf(listedPlugin(PLUGIN_ID))]);
const box = pluginHost("box");

// Each screen says which host it is for, as the host the plugin is given.
const CLIENT_BUNDLE = `(function(require) {
  const React = require("react");
  const { Text } = require("react-native");
  const screen = (title) => ({
    id: title.toLowerCase(),
    title,
    icon: "Settings",
    Component: ({ host }) => React.createElement(Text, null, title + " of " + host.id),
  });
  return { default: function(plugin) {
    plugin.addSettingsScreen(screen("General"));
    plugin.addSettingsScreen(screen("Advanced"));
    return function() {};
  }};
})`;

let unmount: (() => void) | undefined;

beforeEach(async () => {
  vi.stubGlobal("React", React);
  const serverIds = [laptop.serverId, desk.serverId];
  seedSessionHosts(serverIds);
  await vi.waitFor(() =>
    expect(Object.keys(useSessionStore.getState().sessions).sort()).toEqual([...serverIds].sort()),
  );
  for (const serverId of serverIds) {
    useSessionStore.getState().updateSessionServerInfo(serverId, {
      serverId,
      hostname: serverId,
      version: "0.20.3",
      features: { plugins: true, pluginSettings: true },
    });
    pluginExecutionApprovals.setDecision(serverId, PLUGIN_ID, "approved");
    pluginRegistry.installCatalog(
      serverId,
      [
        catalogFixture({
          id: PLUGIN_ID,
          requirements: { paseo: ">=0.8.0" },
          clientBundle: CLIENT_BUNDLE,
        }),
      ],
      { audio: { play: async () => 0 } },
    );
  }
});

afterEach(() => {
  unmount?.();
  unmount = undefined;
  for (const { serverId } of [laptop, desk]) {
    pluginRegistry.removeHost(serverId);
    pluginExecutionApprovals.clearHost(serverId);
  }
  seedSessionHosts([]);
  vi.unstubAllGlobals();
});

function SettingsOf({ hosts }: { hosts: readonly PluginHost[] }) {
  const settings = usePluginPageSettings(hosts, LISTING, findPlugin(hostPlugins(hosts), LISTING));
  return settings ? <PluginPageSettingsCards settings={settings} named={hosts.length > 1} /> : null;
}

function renderSettings(hosts: readonly PluginHost[]) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  act(() =>
    root.render(
      <CoreRegistriesProvider>
        <ToastProvider>
          <SettingsOf hosts={hosts} />
        </ToastProvider>
      </CoreRegistriesProvider>,
    ),
  );
  unmount = () => {
    act(() => root.unmount());
    container.remove();
  };
}

const card = (serverId: string) => page.getByTestId(`plugin-settings-${serverId}`);

it("shows each host's settings in a card of its own, on its own screen", async () => {
  renderSettings([laptop, desk, box]);
  await expect.element(card("laptop")).toHaveTextContent("General of laptop");
  await expect.element(card("desk")).toHaveTextContent("General of desk");
  await expect.element(card("box")).not.toBeInTheDocument();

  await card("desk").getByText("Advanced", { exact: true }).click();
  await expect.element(card("desk")).toHaveTextContent("Advanced of desk");
  await expect.element(card("laptop")).toHaveTextContent("General of laptop");
});

it("leaves the only host out of its settings", async () => {
  renderSettings([laptop]);
  await expect.element(page.getByText("General of laptop")).toBeInTheDocument();
  await expect.element(card("laptop")).not.toBeInTheDocument();
  await expect.element(page.getByText("laptop", { exact: true })).not.toBeInTheDocument();
});
