/**
 * @vitest-environment jsdom
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginListItem, PluginUpdatePreview } from "@getpaseo/protocol/messages";
import type { PluginListing } from "@getpaseo/protocol/plugin-registry";

const state = vi.hoisted(() => ({
  plugins: [] as PluginListItem[],
  updates: [] as PluginUpdatePreview[],
  listing: undefined as PluginListing | undefined,
}));

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en" },
  }),
}));

vi.mock("expo-router", () => ({
  router: { push: vi.fn(), replace: vi.fn() },
}));

vi.mock("@/contexts/toast-api-context", () => ({
  useToast: () => ({ show: vi.fn() }),
}));

vi.mock("@/constants/layout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/constants/layout")>()),
  useIsCompactFormFactor: () => false,
}));

vi.mock("@/runtime/host-features", () => ({
  useHostFeature: () => true,
}));

vi.mock("@/runtime/host-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/runtime/host-runtime")>()),
  useHostRuntimeClient: () => null,
  useHostRuntimeIsConnected: () => true,
}));

vi.mock("@/plugins/registry", () => ({
  useInstalledPlugin: () => undefined,
  usePluginCatalogStatus: () => "ready",
  usePluginEvaluationError: () => undefined,
}));

vi.mock("./actions", () => ({
  usePluginActions: () => ({ pending: null, run: vi.fn() }),
}));

vi.mock("./plugins-off-alert", () => ({
  PluginsOffAlert: () => null,
}));

vi.mock("./menus", () => ({
  PluginActionsMenu: () => null,
}));

vi.mock("./queries", () => ({
  useLivePluginList: () => ({ data: state.plugins, isLoading: false }),
  usePluginDirectory: () => ({
    supported: true,
    query: {
      data: state.listing
        ? {
            plugins: [state.listing],
            categories: [],
            featured: [],
            registry: { name: "Paseo", url: "https://plugins.paseo.sh" },
            schemaVersion: 1,
            generatedAt: "2026-01-01T00:00:00Z",
          }
        : undefined,
    },
  }),
  usePluginListing: () => ({ data: undefined, isLoading: false, error: null }),
  usePluginUpdates: () => ({ data: state.updates }),
}));

import { InstalledTab } from "./installed-tab";
import { PluginPage } from "./plugin-page";

const LOCAL_ICON_DATA_URL = "data:image/png;base64,iVBORw0KGgo=";
const LISTING_ICON_URL = "https://cdn.test/listed-icon.png";

const LOCAL_DEV_SUBJECT = { kind: "installed", pluginId: "local-dev" } as const;
const LISTED_NO_ICON_SUBJECT = { kind: "installed", pluginId: "listed-no-icon" } as const;

const roots: Array<ReturnType<typeof createRoot>> = [];
const containers: HTMLElement[] = [];

function render(node: React.ReactElement): HTMLElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  containers.push(container);
  const queryClient = new QueryClient();
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>);
  });
  return container;
}

function makePlugin(overrides: Partial<PluginListItem> & { id: string }): PluginListItem {
  return {
    path: `/plugins/${overrides.id}`,
    enabled: true,
    status: "running",
    ...overrides,
  };
}

function makeListing(overrides: Partial<PluginListing> & { id: string }): PluginListing {
  return {
    name: overrides.id,
    description: "Listed plugin",
    categories: [],
    author: { github: "acme" },
    repository: { url: `https://github.com/${overrides.id}` },
    artifact: { kind: "git", commit: "a".repeat(40) },
    media: [],
    submittedAt: "2026-01-01T00:00:00Z",
    reviewedAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    publishedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.plugins = [];
  state.updates = [];
  state.listing = undefined;
});

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const container of containers.splice(0)) container.remove();
  vi.unstubAllGlobals();
});

describe("local plugin icons in gallery", () => {
  it("renders local iconDataUrl in InstalledTab installed rows and update rows", () => {
    const localPlugin = makePlugin({
      id: "local-dev",
      name: "Local Dev",
      icon: "assets/icon.png",
      iconDataUrl: LOCAL_ICON_DATA_URL,
      installation: { identity: { kind: "directory", path: "/plugins/local-dev" } },
    });
    const unlistedGitPlugin = makePlugin({
      id: "git-tool",
      name: "Git Tool",
      icon: "icon.png",
      iconDataUrl: LOCAL_ICON_DATA_URL,
      installation: {
        identity: { kind: "git", remote: "https://example.com/git-tool.git", pluginPath: "." },
        currentRevision: "a".repeat(40),
      },
    });
    const listedPlugin = makePlugin({
      id: "listed-tool",
      name: "Listed Tool",
      icon: "icon.png",
      iconDataUrl: LOCAL_ICON_DATA_URL,
      installation: {
        identity: {
          kind: "git",
          remote: "https://github.com/acme/listed-tool.git",
          pluginPath: ".",
          registry: { url: "https://plugins.paseo.sh", id: "acme/listed-tool" },
        },
        currentRevision: "a".repeat(40),
      },
    });
    const noIconPlugin = makePlugin({
      id: "plain-tool",
      name: "Plain Tool",
      icon: "missing.png",
    });

    const listedEntry = makeListing({ id: "acme/listed-tool", icon: LISTING_ICON_URL });
    state.updates = [
      {
        id: "git-tool",
        outcome: "update",
        current: unlistedGitPlugin.installation,
        target: { kind: "git", commit: "b".repeat(40) },
        links: [],
      },
    ];

    const container = render(
      <InstalledTab
        serverId="host-1"
        plugins={[localPlugin, unlistedGitPlugin, listedPlugin, noIconPlugin]}
        listings={new Map([[listedEntry.id, listedEntry]])}
        query=""
        onBrowse={vi.fn()}
      />,
    );

    const localRow = container.querySelector('[data-testid="plugin-row-local-dev"]');
    expect(localRow?.querySelector("img")?.getAttribute("src")).toBe(LOCAL_ICON_DATA_URL);

    const updateRow = container.querySelector('[data-testid="plugin-update-git-tool"]');
    expect(updateRow?.querySelector("img")?.getAttribute("src")).toBe(LOCAL_ICON_DATA_URL);

    const listedRow = container.querySelector('[data-testid="plugin-row-listed-tool"]');
    const listedImages = Array.from(listedRow?.querySelectorAll("img") ?? []).map((img) =>
      img.getAttribute("src"),
    );
    expect(listedImages).toContain(LISTING_ICON_URL);
    expect(listedImages).not.toContain(LOCAL_ICON_DATA_URL);

    const plainRow = container.querySelector('[data-testid="plugin-row-plain-tool"]');
    expect(plainRow?.querySelector("img")).toBeNull();
    expect(plainRow?.textContent).toContain("P");
  });

  it("renders local iconDataUrl on PluginPage for an unlisted local plugin", () => {
    state.plugins = [
      makePlugin({
        id: "local-dev",
        name: "Local Dev",
        icon: "assets/icon.png",
        iconDataUrl: LOCAL_ICON_DATA_URL,
        installation: { identity: { kind: "directory", path: "/plugins/local-dev" } },
      }),
    ];

    const container = render(
      <PluginPage serverId="host-1" subject={LOCAL_DEV_SUBJECT} onBack={vi.fn()} />,
    );

    expect(container.querySelector("img")?.getAttribute("src")).toBe(LOCAL_ICON_DATA_URL);
  });

  it("falls back to local iconDataUrl on PluginPage when a registry listing has no icon", () => {
    state.plugins = [
      makePlugin({
        id: "listed-no-icon",
        name: "Listed No Icon",
        icon: "assets/icon.png",
        iconDataUrl: LOCAL_ICON_DATA_URL,
        installation: {
          identity: {
            kind: "git",
            remote: "https://github.com/acme/listed-no-icon.git",
            pluginPath: ".",
            registry: { url: "https://plugins.paseo.sh", id: "acme/listed-no-icon" },
          },
          currentRevision: "a".repeat(40),
        },
      }),
    ];
    state.listing = makeListing({ id: "acme/listed-no-icon", icon: undefined });

    const container = render(
      <PluginPage serverId="host-1" subject={LISTED_NO_ICON_SUBJECT} onBack={vi.fn()} />,
    );

    const images = Array.from(container.querySelectorAll("img")).map((img) =>
      img.getAttribute("src"),
    );
    expect(images).toContain(LOCAL_ICON_DATA_URL);
  });
});
