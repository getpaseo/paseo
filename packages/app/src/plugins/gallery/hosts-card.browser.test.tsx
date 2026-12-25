import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ToastProvider } from "@/contexts/toast-context";
import { i18n } from "@/i18n/i18next";
import type { PluginCommands } from "./commands";
import { PluginHostsCard } from "./hosts-card";
import type { PluginOperation } from "./operations";
import { findPlugin, pluginsByListing, type HostCopy, type PluginHost } from "./plugin-hosts";
import { copyOf, listedPlugin, localPlugin, pluginHost, updateFor } from "./plugin-hosts.fixtures";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
  vi.unstubAllGlobals();
});

/** Keeps what the user asked for instead of sending it to a host. */
function recordingCommands() {
  const asked: string[] = [];
  const names = (copies: readonly HostCopy[]) => copies.map((copy) => copy.host.label).join();
  const commands: PluginCommands = {
    install: async () => {},
    installSource: async () => [],
    reportFailures: () => {},
    update: (copies) => void asked.push(`update on ${names(copies)}`),
    change: (change, copies) => void asked.push(`${change} on ${names(copies)}`),
    remove: async (copies) => {
      asked.push(`remove on ${names(copies)}`);
      return true;
    },
  };
  return { asked, commands };
}

function renderCard(
  hosts: readonly PluginHost[],
  pluginId: string,
  operations: Record<string, PluginOperation> = {},
) {
  vi.stubGlobal("React", React);
  const { asked, commands } = recordingCommands();
  const entry = findPlugin(hosts, { kind: "installed", serverId: "", pluginId });
  const plugins = entry ? [entry] : [];
  const card: ComponentProps<typeof PluginHostsCard> = {
    gallery: {
      hosts,
      scope: { kind: "all" },
      shown: hosts,
      plugins,
      byListing: pluginsByListing(plugins),
      commands,
    },
    entry,
    listingId: entry?.listingId ?? pluginId,
    run: { hosts: new Map(Object.entries(operations)), progress: null },
    onInstall: (targets) => asked.push(`install on ${targets.map((host) => host.label)}`),
    onRemoved: () => asked.push("removed"),
  };
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  act(() =>
    root.render(
      <CoreRegistriesProvider>
        <QueryClientProvider client={new QueryClient()}>
          <ToastProvider>
            <PluginHostsCard {...card} />
          </ToastProvider>
        </QueryClientProvider>
      </CoreRegistriesProvider>,
    ),
  );
  unmount = () => {
    act(() => root.unmount());
    container.remove();
  };
  return { asked };
}

const row = (serverId: string) => page.getByTestId(`plugin-host-${serverId}`);
const actionsOn = (host: string) =>
  page.getByRole("button", {
    name: i18n.t("settings.plugins.gallery.hosts.actions", { host }),
    exact: true,
  });

it("ends each host's row with what can be done there", async () => {
  const notes = listedPlugin("acme/notes");
  const { asked } = renderCard(
    [
      pluginHost("laptop", [copyOf(notes, { update: updateFor("acme/notes") })]),
      pluginHost("desk", [copyOf({ ...notes, enabled: false })]),
      pluginHost("box"),
      pluginHost("away", [], { state: "offline" }),
    ],
    "acme/notes",
  );

  await expect.element(page.getByTestId("plugin-page-hosts")).toHaveTextContent("away is offline");
  await expect.element(row("away")).not.toBeInTheDocument();
  await expect.element(row("laptop")).toHaveTextContent("1.0.0 · Update to 1.1.0");
  await expect.element(row("desk")).toHaveTextContent("1.0.0 · Disabled");
  await expect.element(row("box")).toHaveTextContent("Not installed");
  await expect.element(actionsOn("box")).not.toBeInTheDocument();

  await row("box").getByRole("button").click();
  await actionsOn("laptop").click();
  await page.getByRole("menuitem", { name: "Update to 1.1.0" }).click();
  await actionsOn("desk").click();
  await page.getByRole("menuitem", { name: "Enable", exact: true }).click();
  expect(asked).toEqual(["install on box", "update on laptop", "enable on desk"]);
});

it("tells the page once a host's copy is uninstalled", async () => {
  const { asked } = renderCard(
    [pluginHost("laptop", [copyOf(listedPlugin("acme/notes"))]), pluginHost("desk")],
    "acme/notes",
  );
  await actionsOn("laptop").click();
  await page.getByRole("menuitem", { name: "Uninstall", exact: true }).click();
  await expect.poll(() => asked).toEqual(["remove on laptop", "removed"]);
});

it("offers nothing where a local plugin cannot go, or while a host is being changed", async () => {
  renderCard(
    [
      pluginHost("laptop", [copyOf(localPlugin("scratch"))]),
      pluginHost("desk", [copyOf(localPlugin("scratch"))]),
      pluginHost("box"),
    ],
    "scratch",
    { desk: { kind: "reload", status: "running" } },
  );
  await expect.element(row("laptop")).toHaveTextContent("Local plugin · Enabled");
  await expect.element(row("box")).toHaveTextContent("Can't install, local to laptop, desk");
  expect(row("box").getByRole("button").elements()).toEqual([]);
  expect(row("desk").getByRole("button").elements()).toEqual([]);
});

it("offers to install a listing that is on no host yet", async () => {
  const { asked } = renderCard([pluginHost("laptop"), pluginHost("desk")], "acme/new");
  await expect.element(row("laptop")).toHaveTextContent("Not installed");
  await row("desk").getByRole("button").click();
  expect(asked).toEqual(["install on desk"]);
});
