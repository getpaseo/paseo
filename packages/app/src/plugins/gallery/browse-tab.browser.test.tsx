import type { PluginListing } from "@getpaseo/protocol/plugin-registry";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ToastProvider } from "@/contexts/toast-context";
import { i18n } from "@/i18n/i18next";
import { BrowseTab } from "./browse-tab";
import type { PluginCommands } from "./commands";
import type { DirectoryAvailability } from "./directory";
import { hostPlugins, type PluginHost } from "./plugin-hosts";
import { copyOf, listedPlugin, pluginHost } from "./plugin-hosts.fixtures";
import type { MergedPluginDirectory } from "./queries";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const LISTING: PluginListing = {
  id: "acme/notes",
  name: "Notes",
  description: "Take notes",
  categories: [],
  author: { github: "acme" },
  repository: { url: "https://github.com/acme/notes" },
  artifact: { kind: "git", commit: "a".repeat(40) },
  media: [],
  submittedAt: "2026-10-01T00:00:00.000Z",
  reviewedAt: "2026-10-02T00:00:00.000Z",
  updatedAt: "2026-10-02T00:00:00.000Z",
  publishedAt: "2026-10-02T00:00:00.000Z",
};

const NEW_LISTING: PluginListing = {
  ...LISTING,
  id: "acme/timer",
  name: "Timer",
  description: "Track time",
};

const NOOP_COMMANDS: PluginCommands = {
  install: async () => {},
  installSource: async () => [],
  reportFailures: () => {},
  update: () => {},
  change: () => {},
  remove: async () => true,
};

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
  vi.unstubAllGlobals();
});

function makeDirectory(overrides: Partial<MergedPluginDirectory>): MergedPluginDirectory {
  return {
    supported: true,
    availability: { kind: "available" },
    index: undefined,
    pending: false,
    failures: [],
    retry: () => {},
    readerOf: () => undefined,
    open: () => {},
    prefetch: () => {},
    ...overrides,
  };
}

const NOOP_INSTALL = () => {};

function makeGallery(hosts: readonly PluginHost[]) {
  return { ...hostPlugins(hosts), commands: NOOP_COMMANDS };
}

function renderBrowseTab(hosts: readonly PluginHost[], directory: MergedPluginDirectory) {
  vi.stubGlobal("React", React);
  const gallery = makeGallery(hosts);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  act(() =>
    root.render(
      <CoreRegistriesProvider>
        <QueryClientProvider client={new QueryClient()}>
          <ToastProvider>
            <BrowseTab gallery={gallery} directory={directory} query="" onInstall={NOOP_INSTALL} />
          </ToastProvider>
        </QueryClientProvider>
      </CoreRegistriesProvider>,
    ),
  );
  unmount = () => {
    act(() => root.unmount());
    container.remove();
  };
}

describe("BrowseTab", () => {
  it("shows the non-retry read-access update notice on older collaborator hosts without the generic update lie", async () => {
    const collab = pluginHost("collab", [], { state: "ready", canManage: false });
    const offline = pluginHost("offline", [], { state: "offline", canManage: false });
    const availability: DirectoryAvailability = { kind: "requiresUpdateForReadAccess" };
    renderBrowseTab(
      [collab, offline],
      makeDirectory({ supported: false, availability, failures: [] }),
    );

    await expect
      .element(page.getByText(i18n.t("settings.plugins.gallery.directory.updateForReadAccess")))
      .toBeInTheDocument();
    await expect
      .element(page.getByText(i18n.t("settings.plugins.gallery.directory.update"), { exact: true }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByText(i18n.t("settings.plugins.gallery.directory.errorTitle")))
      .not.toBeInTheDocument();
    expect(
      page.getByRole("button", { name: i18n.t("settings.plugins.states.retry") }).elements(),
    ).toEqual([]);
  });

  it("hides Install and single-host Uninstall for collaborators browsing read-only", async () => {
    const collab = pluginHost("collab", [copyOf(listedPlugin("acme/notes"))], {
      state: "ready",
      canManage: false,
    });
    renderBrowseTab(
      [collab],
      makeDirectory({
        index: {
          categories: [],
          featured: [],
          plugins: [LISTING, NEW_LISTING],
        },
      }),
    );

    await expect.element(page.getByTestId("plugin-listing-acme/notes")).toBeInTheDocument();
    await expect.element(page.getByTestId("plugin-listing-acme/timer")).toBeInTheDocument();
    await expect.element(page.getByTestId("plugin-uninstall-acme/notes")).not.toBeInTheDocument();
    await expect.element(page.getByTestId("plugin-install-acme/timer")).not.toBeInTheDocument();
  });

  it("shows Update this host only for connected hosts that genuinely lack pluginRegistry", async () => {
    const old = pluginHost("old", [], {
      state: "ready",
      installs: { listings: false, sources: true },
    });
    renderBrowseTab(
      [old],
      makeDirectory({ supported: false, availability: { kind: "unsupported" } }),
    );

    await expect
      .element(page.getByText(i18n.t("settings.plugins.gallery.directory.update")))
      .toBeInTheDocument();
  });

  it("shows loading skeleton and host failure instead of Update this host", async () => {
    const loading = pluginHost("loading", [], { state: "loading" });
    renderBrowseTab(
      [loading],
      makeDirectory({ supported: false, availability: { kind: "loading" } }),
    );
    await expect.element(page.getByTestId("plugin-directory-loading")).toBeInTheDocument();
    await expect
      .element(page.getByText(i18n.t("settings.plugins.gallery.directory.update"), { exact: true }))
      .not.toBeInTheDocument();

    unmount?.();
    const failed = pluginHost("failed", [], { state: "failed", error: "List failed" });
    renderBrowseTab(
      [failed],
      makeDirectory({ supported: false, availability: { kind: "failed", hosts: [failed] } }),
    );
    await expect
      .element(page.getByText(i18n.t("settings.plugins.states.errorTitle")))
      .toBeInTheDocument();
    await expect
      .element(page.getByText(i18n.t("settings.plugins.gallery.directory.update"), { exact: true }))
      .not.toBeInTheDocument();
  });
});
