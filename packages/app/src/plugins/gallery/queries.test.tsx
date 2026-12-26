/**
 * @vitest-environment jsdom
 */
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { PluginListing, PluginListingIndex } from "@getpaseo/protocol/plugin-registry";
import { waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useHostRuntimeConnectionStatus } from "@/runtime/host-runtime";
import { connectReconnectingHost } from "@/test/reconnecting-host";
import { pluginHost } from "./plugin-hosts.fixtures";
import { useFreshListings, useMergedPluginDirectory, usePluginListing } from "./queries";

type ListingDetail = Awaited<ReturnType<DaemonClient["getRegistryPlugin"]>>;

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
      getRegistryPlugin: async () => LISTING as ListingDetail,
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
    expect(result.current.pending).toBe(false);
  });
});

describe("plugin listings", () => {
  it("keep the open listing while its host is away", async () => {
    const connection = await connectRegistryHost("listing-kept");
    const { result } = connection.render(() => ({
      page: usePluginListing("listing-kept", LISTING.id),
      install: useFreshListings([{ serverId: "listing-kept", listingId: LISTING.id }]),
    }));
    await waitFor(() => expect(result.current.page.data).toBeDefined());
    await waitFor(() => expect(result.current.install[0]!.pending).toBe(false));

    await connection.disconnect();

    expect(result.current.page.data?.id).toBe(LISTING.id);
    expect(result.current.install[0]).toMatchObject({
      pending: false,
      listing: { id: LISTING.id },
    });
  });
});
