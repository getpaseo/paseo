/**
 * @vitest-environment jsdom
 */
import { DaemonRpcError } from "@getpaseo/client";
import type {
  PluginListing,
  PluginListingDetail,
  PluginListingIndex,
} from "@getpaseo/protocol/plugin-registry";
import { QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { queryClient } from "@/data/query-client";
import {
  HostRuntimeStore,
  HostRuntimeStoreProvider,
  useHostRuntimeConnectionStatus,
} from "@/runtime/host-runtime";
import { createConnectedHostClient } from "@/test/connected-host";
import { connectReconnectingHost } from "@/test/reconnecting-host";
import { defaultHostAppearance } from "@/hosts/appearance";
import { pluginHost } from "./plugin-hosts.fixtures";
import { useFreshListings, useMergedPluginDirectory, usePluginListing } from "./queries";

const LISTING: PluginListing = {
  id: "acme/notes",
  name: "Notes",
  description: "",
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

/** What the detail read adds to the index entry, so a test can tell the two apart. */
const DETAIL: PluginListingDetail = { ...LISTING, readme: "# Notes" };

const INDEX: PluginListingIndex = {
  schemaVersion: 1,
  generatedAt: "2026-10-02T00:00:00.000Z",
  registry: { name: "main", url: "https://main.example.com" },
  categories: [],
  plugins: [LISTING],
  featured: [],
};

async function connectRegistryHost(serverId: string) {
  return connectReconnectingHost({
    serverId,
    features: { pluginRegistry: true },
    answers: {
      listPluginRegistry: async () => INDEX,
      getRegistryPlugin: async () => DETAIL,
    },
  });
}

/** The gallery's view of the host: ready while connected, offline otherwise. */
function useGalleryHost(serverId: string) {
  const connected = useHostRuntimeConnectionStatus(serverId) === "online";
  return pluginHost(serverId, [], { state: connected ? "ready" : "offline" });
}

describe("useMergedPluginDirectory", () => {
  it("keeps a host's directory while it is away", async () => {
    const connection = await connectRegistryHost("directory-kept");
    const { result } = connection.render(() =>
      useMergedPluginDirectory([useGalleryHost("directory-kept")]),
    );
    await waitFor(() => expect(result.current.index?.plugins).toHaveLength(1));

    await connection.disconnect();

    expect(result.current.index?.plugins).toHaveLength(1);
    expect(result.current.supported).toBe(true);
    expect(result.current.pending).toBe(false);
  });

  it("does not wait for a host that is away and was never read", async () => {
    const connection = await connectRegistryHost("directory-unread");
    await connection.disconnect();

    const { result } = connection.render(() =>
      useMergedPluginDirectory([useGalleryHost("directory-unread")]),
    );

    expect(result.current.supported).toBe(false);
    expect(result.current.availability).toEqual({ kind: "offline" });
    expect(result.current.pending).toBe(false);
  });

  it("lets a collaborator read the directory from an updated host", async () => {
    const connection = await connectRegistryHost("directory-collab-ok");
    const { result } = connection.render(() =>
      useMergedPluginDirectory([
        pluginHost("directory-collab-ok", [], { state: "ready", canManage: false }),
      ]),
    );

    await waitFor(() =>
      expect({
        avail: result.current.availability,
        fail: result.current.failures,
        pend: result.current.pending,
        count: result.current.index?.plugins.length,
      }).toEqual({ avail: { kind: "available" }, fail: [], pend: false, count: 1 }),
    );
    expect(result.current.failures).toEqual([]);
  });

  it("does not retry access_denied on an older collaborator host and reports requiresUpdateForReadAccess when alone", async () => {
    const listPluginRegistry = vi.fn(async () => {
      throw new DaemonRpcError({
        requestId: "req-old",
        requestType: "plugin.registry.list.request",
        code: "access_denied",
        error: "Session is not authorized for plugin.registry.list.request",
      });
    });
    const connection = await connectReconnectingHost({
      serverId: "directory-collab-old",
      features: { pluginRegistry: true },
      answers: { listPluginRegistry, getRegistryPlugin: async () => DETAIL },
    });
    const { result } = connection.render(() =>
      useMergedPluginDirectory([
        pluginHost("directory-collab-old", [], { state: "ready", canManage: false }),
        pluginHost("directory-offline-other", [], { state: "offline", canManage: false }),
      ]),
    );

    await waitFor(() =>
      expect(result.current.availability).toEqual({ kind: "requiresUpdateForReadAccess" }),
    );
    expect(result.current.supported).toBe(false);
    expect(result.current.failures).toEqual([]);
    expect(listPluginRegistry).toHaveBeenCalledTimes(1);
  });

  it("suppresses access_denied from failures when another host serves the directory", async () => {
    const oldList = vi.fn(async () => {
      throw new DaemonRpcError({
        requestId: "req-old",
        requestType: "plugin.registry.list.request",
        code: "access_denied",
        error: "Session is not authorized for plugin.registry.list.request",
      });
    });
    const okList = vi.fn(async () => INDEX);
    const oldClient = createConnectedHostClient({
      serverId: "directory-mixed-old",
      features: { pluginRegistry: true },
      answers: {
        listPluginRegistry: oldList,
        getRegistryPlugin: async () => DETAIL,
      },
    });
    const okClient = createConnectedHostClient({
      serverId: "directory-mixed-ok",
      features: { pluginRegistry: true },
      answers: {
        listPluginRegistry: okList,
        getRegistryPlugin: async () => DETAIL,
      },
    });
    const clients = new Map([
      ["directory-mixed-old", oldClient],
      ["directory-mixed-ok", okClient],
    ]);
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
        getClientId: async () => "connected-host-test",
        createClient: ({ host }) => clients.get(host.serverId)!,
        connectToDaemon: async ({ host }) => ({
          client: clients.get(host.serverId)!,
          serverId: host.serverId,
          hostname: host.serverId,
        }),
        mountClientHandlers: () => () => {},
      },
    });
    const hostProfile = (serverId: string, port: number) => ({
      serverId,
      label: serverId,
      appearance: defaultHostAppearance(),
      lifecycle: {},
      connections: [
        {
          id: `conn-${serverId}`,
          type: "directTcp" as const,
          endpoint: `127.0.0.1:${port}`,
          useTls: false,
        },
      ],
      preferredConnectionId: `conn-${serverId}`,
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-01T00:00:00.000Z",
    });
    store.syncHosts([hostProfile("directory-mixed-old", 1), hostProfile("directory-mixed-ok", 2)]);
    onTestFinished(() => {
      store.dispose();
      queryClient.clear();
    });
    await waitFor(() => {
      expect(store.getSnapshot("directory-mixed-old")?.connectionStatus).toBe("online");
      expect(store.getSnapshot("directory-mixed-ok")?.connectionStatus).toBe("online");
    });

    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={queryClient}>
        <HostRuntimeStoreProvider store={store}>{children}</HostRuntimeStoreProvider>
      </QueryClientProvider>
    );
    const { result, unmount } = renderHook(
      () =>
        useMergedPluginDirectory([
          pluginHost("directory-mixed-old", [], { state: "ready", canManage: false }),
          pluginHost("directory-mixed-ok", [], { state: "ready", canManage: true }),
        ]),
      { wrapper },
    );
    onTestFinished(unmount);

    await waitFor(() => expect(result.current.index?.plugins).toHaveLength(1));
    expect(result.current.availability).toEqual({ kind: "available" });
    expect(result.current.failures).toEqual([]);
    expect(oldList).toHaveBeenCalledTimes(1);
    expect(okList).toHaveBeenCalledTimes(1);
  });
});

describe("plugin listings", () => {
  it("does not retry access_denied when reading a listing detail", async () => {
    const getRegistryPlugin = vi.fn(async () => {
      throw new DaemonRpcError({
        requestId: "req-listing",
        requestType: "plugin.registry.get.request",
        code: "access_denied",
        error: "Session is not authorized for plugin.registry.get.request",
      });
    });
    const connection = await connectReconnectingHost({
      serverId: "listing-denied",
      features: { pluginRegistry: true },
      answers: { listPluginRegistry: async () => INDEX, getRegistryPlugin },
    });
    const { result } = connection.render(() => ({
      page: usePluginListing("listing-denied", LISTING.id),
      install: useFreshListings([{ serverId: "listing-denied", listingId: LISTING.id }]),
    }));

    await waitFor(() => expect(result.current.page.isError).toBe(true));
    await waitFor(() => expect(result.current.install[0]!.pending).toBe(false));
    expect(getRegistryPlugin).toHaveBeenCalledTimes(1);
  });
  it("keep the open listing while its host is away", async () => {
    const connection = await connectRegistryHost("listing-kept");
    const { result } = connection.render(() => ({
      page: usePluginListing("listing-kept", LISTING.id),
      install: useFreshListings([{ serverId: "listing-kept", listingId: LISTING.id }]),
    }));
    await waitFor(() => expect(result.current.page.data).toBeDefined());
    await waitFor(() => expect(result.current.install[0]!.pending).toBe(false));

    await connection.disconnect();

    expect(result.current.page.data).toEqual(DETAIL);
    expect(result.current.install[0]).toMatchObject({ pending: false, listing: DETAIL });
  });
});
