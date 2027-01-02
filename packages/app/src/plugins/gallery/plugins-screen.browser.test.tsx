import { DaemonRpcError } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { PluginListItem, ServerInfoStatusPayload } from "@getpaseo/protocol/messages";
import type { PluginListing, PluginListingIndex } from "@getpaseo/protocol/plugin-registry";
import { QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ToastProvider } from "@/contexts/toast-context";
import { queryClient } from "@/data/query-client";
import { defaultHostAppearance } from "@/hosts/appearance";
import { i18n } from "@/i18n/i18next";
import { HostRuntimeStore, HostRuntimeStoreProvider } from "@/runtime/host-runtime";
import type { HostConnection } from "@/types/host-connection";
import { useSessionStore } from "@/stores/session-store";
import { createConnectedHostClient, createHostConnection } from "@/test/connected-host";
import { PluginsScreen } from "./plugins-screen";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const LISTING: PluginListing = {
  id: "acme/notes",
  name: "Notes",
  description: "Rich directory notes description",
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

const UNINSTALLED_TIMER: PluginListing = {
  ...LISTING,
  id: "acme/timer",
  name: "Timer",
  description: "Track time",
};

const INDEX: PluginListingIndex = {
  schemaVersion: 1,
  generatedAt: "2026-10-02T00:00:00.000Z",
  registry: { name: "main", url: "https://main.example.com" },
  categories: [],
  plugins: [LISTING, UNINSTALLED_TIMER],
  featured: [],
};

const INSTALLED_NOTES: PluginListItem = {
  id: "acme/notes",
  name: "Notes",
  path: "/plugins/acme/notes",
  enabled: true,
  status: "running",
  installation: {
    identity: {
      kind: "npm",
      packageName: "@acme/notes",
      pluginPath: ".",
      registry: { id: "acme/notes", url: "https://main.example.com" },
    },
    currentRevision: "1.0.0",
  },
};

function hostProfile(serverId: string, port: number) {
  return {
    serverId,
    label: serverId,
    appearance: defaultHostAppearance(),
    lifecycle: {},
    connections: [
      {
        id: `conn-${serverId}`,
        type: "directTcp",
        endpoint: `127.0.0.1:${port}`,
        useTls: false,
      } satisfies HostConnection,
    ],
    preferredConnectionId: `conn-${serverId}`,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
  };
}

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  queryClient.clear();
  vi.unstubAllGlobals();
});

async function mountPluginsScreen(input: {
  serverId: string;
  serverInfo: ServerInfoStatusPayload;
  listPlugins?: () => Promise<PluginListItem[]>;
  listPluginRegistry?: () => Promise<PluginListingIndex>;
  includeOfflineHost?: boolean;
}) {
  vi.stubGlobal("React", React);
  const offlineId = `${input.serverId}-offline`;
  const onlineConnection = createHostConnection();
  const offlineConnection = createHostConnection();
  offlineConnection.disconnect();

  const onlineClient = createConnectedHostClient({
    serverId: input.serverId,
    features: input.serverInfo.features,
    connection: onlineConnection,
    answers: {
      getLastServerInfoMessage: () => input.serverInfo,
      listPlugins: input.listPlugins ?? (async () => []),
      listPluginRegistry: input.listPluginRegistry ?? (async () => INDEX),
    },
  });
  const offlineClient = createConnectedHostClient({
    serverId: offlineId,
    connection: offlineConnection,
  });
  offlineConnection.reconnect();

  const clients = new Map<string, DaemonClient>([[input.serverId, onlineClient]]);
  if (input.includeOfflineHost) clients.set(offlineId, offlineClient);

  const storageData = new Map<string, string>();
  const store = new HostRuntimeStore({
    storage: {
      getItem: async (key) => storageData.get(key) ?? null,
      setItem: async (key, value) => {
        storageData.set(key, value);
      },
      removeItem: async (key) => {
        storageData.delete(key);
      },
    },
    deps: {
      getClientId: async () => "plugins-screen-test",
      createClient: ({ host }) => clients.get(host.serverId)!,
      connectToDaemon: async ({ host }) => ({
        client: clients.get(host.serverId)!,
        serverId: host.serverId,
        hostname: host.serverId,
      }),
      mountClientHandlers: () => () => {},
    },
  });
  // Register cleanup immediately so setup failures still stop host controllers and probes.
  cleanup = () => {
    store.syncHosts([]);
    store.dispose();
  };

  const profiles = [hostProfile(input.serverId, 1)];
  if (input.includeOfflineHost) profiles.push(hostProfile(offlineId, 2));
  store.syncHosts(profiles);
  // Also list them in the host registry so useHosts() returns both hosts.
  await store.upsertConnectionFromListen({
    serverId: input.serverId,
    hostname: input.serverId,
    listenAddress: "127.0.0.1:1",
  });
  if (input.includeOfflineHost) {
    await store.upsertConnectionFromListen({
      serverId: offlineId,
      hostname: offlineId,
      listenAddress: "127.0.0.1:2",
    });
  }

  await expect.poll(() => store.getSnapshot(input.serverId)?.connectionStatus).toBe("online");
  if (input.includeOfflineHost) {
    await expect.poll(() => store.getSnapshot(offlineId)?.connectionStatus).toBe("online");
    act(() => offlineConnection.disconnect());
    await expect.poll(() => store.getSnapshot(offlineId)?.connectionStatus).not.toBe("online");
  }

  // Wait for onlineClient's serverInfo handshake to settle before writing test serverInfo.
  const serverInfo = input.serverInfo;
  useSessionStore.setState((state) => {
    const onlineSession = state.sessions[input.serverId];
    if (!onlineSession) {
      throw new Error(`Missing session for online host ${input.serverId}`);
    }
    const nextSessions = {
      ...state.sessions,
      [input.serverId]: { ...onlineSession, serverInfo },
    };
    if (input.includeOfflineHost) {
      const offlineSession = state.sessions[offlineId];
      if (!offlineSession) {
        throw new Error(`Missing session for offline host ${offlineId}`);
      }
      nextSessions[offlineId] = { ...offlineSession, serverInfo: null };
    }
    return { sessions: nextSessions };
  });

  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  act(() =>
    root.render(
      <CoreRegistriesProvider>
        <QueryClientProvider client={queryClient}>
          <HostRuntimeStoreProvider store={store}>
            <ToastProvider>
              <PluginsScreen />
            </ToastProvider>
          </HostRuntimeStoreProvider>
        </QueryClientProvider>
      </CoreRegistriesProvider>,
    ),
  );
  cleanup = () => {
    act(() => root.unmount());
    container.remove();
    store.syncHosts([]);
    store.dispose();
  };
}

describe("PluginsScreen", () => {
  it("lets a collaborator browse read-only with directory metadata alongside an offline host without a handshake", async () => {
    await mountPluginsScreen({
      serverId: "screen-collab-ok",
      includeOfflineHost: true,
      serverInfo: {
        status: "server_info",
        serverId: "screen-collab-ok",
        hostname: "shared",
        version: "0.24.0",
        permissions: ["daemon.read", "workspace.read"],
        features: { pluginManagement: true, pluginRegistry: true },
      },
      listPlugins: async () => [INSTALLED_NOTES],
    });

    await expect.element(page.getByTestId("plugin-tab-browse")).toBeInTheDocument();
    await expect.element(page.getByTestId("plugin-row-acme/notes")).toBeInTheDocument();
    await expect.element(page.getByText("Rich directory notes description")).toBeInTheDocument();

    await page.getByTestId("plugin-tab-browse").click();

    await expect.element(page.getByTestId("plugin-listing-acme/notes")).toBeInTheDocument();
    await expect.element(page.getByTestId("plugin-listing-acme/timer")).toBeInTheDocument();
    await expect.element(page.getByText("acme").first()).toBeInTheDocument();
    // Uninstalled listing exercises the real Install permission guard alongside the offline host.
    await expect.element(page.getByTestId("plugin-install-acme/timer")).not.toBeInTheDocument();
  });

  it("hides single-host Uninstall for a collaborator on a single read-only host", async () => {
    await mountPluginsScreen({
      serverId: "screen-collab-single",
      serverInfo: {
        status: "server_info",
        serverId: "screen-collab-single",
        hostname: "shared",
        version: "0.24.0",
        permissions: ["daemon.read", "workspace.read"],
        features: { pluginManagement: true, pluginRegistry: true },
      },
      listPlugins: async () => [INSTALLED_NOTES],
    });

    await page.getByTestId("plugin-tab-browse").click();

    await expect.element(page.getByTestId("plugin-listing-acme/notes")).toBeInTheDocument();
    await expect.element(page.getByTestId("plugin-uninstall-acme/notes")).not.toBeInTheDocument();
    await expect.element(page.getByTestId("plugin-install-acme/timer")).not.toBeInTheDocument();
  });

  it("shows the non-retry read-access update notice on an older collaborator host alongside an offline host without a handshake", async () => {
    const listPluginRegistry = vi.fn(async () => {
      throw new DaemonRpcError({
        requestId: "req-screen-old",
        requestType: "plugin.registry.list.request",
        code: "access_denied",
        error: "Session is not authorized for plugin.registry.list.request",
      });
    });
    await mountPluginsScreen({
      serverId: "screen-collab-old",
      includeOfflineHost: true,
      serverInfo: {
        status: "server_info",
        serverId: "screen-collab-old",
        hostname: "shared",
        version: "0.23.2",
        permissions: ["daemon.read", "workspace.read"],
        features: { pluginManagement: true, pluginRegistry: true },
      },
      listPluginRegistry,
    });

    await expect.element(page.getByTestId("plugin-tab-browse")).toBeInTheDocument();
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
    expect(listPluginRegistry).toHaveBeenCalledTimes(1);
  });

  it("shows Update this host to browse plugins for a connected manageable host lacking pluginRegistry", async () => {
    await mountPluginsScreen({
      serverId: "screen-old-owner",
      serverInfo: {
        status: "server_info",
        serverId: "screen-old-owner",
        hostname: "old",
        version: "0.15.0",
        permissions: ["daemon.read", "daemon.manage"],
        features: { pluginManagement: true, pluginRegistry: false },
      },
    });

    await expect
      .element(page.getByText(i18n.t("settings.plugins.gallery.directory.update")))
      .toBeInTheDocument();
  });
});
