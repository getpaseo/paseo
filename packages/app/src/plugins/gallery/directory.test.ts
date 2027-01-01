import { describe, expect, it } from "vitest";
import type { PluginListing, PluginListingIndex } from "@getpaseo/protocol/plugin-registry";
import {
  directoryAvailability,
  directoryFailures,
  directoryReader,
  knownIndexes,
  mergeDirectories,
  type HostDirectory,
} from "./directory";
import { pluginHost } from "./plugin-hosts.fixtures";

function listing(id: string, name = id): PluginListing {
  return {
    id,
    name,
    description: "",
    categories: ["utils"],
    author: { github: "acme" },
    repository: { url: `https://github.com/${id}` },
    artifact: { kind: "git", commit: "a".repeat(40) },
    media: [],
    submittedAt: "2026-10-01T00:00:00.000Z",
    reviewedAt: "2026-10-02T00:00:00.000Z",
    updatedAt: "2026-10-02T00:00:00.000Z",
    publishedAt: "2026-10-02T00:00:00.000Z",
  };
}

function directory(
  registry: string,
  plugins: PluginListing[],
  overrides: Partial<PluginListingIndex> = {},
): PluginListingIndex {
  return {
    schemaVersion: 1,
    generatedAt: "2026-10-02T00:00:00.000Z",
    registry: { name: registry, url: `https://${registry}.example.com` },
    categories: [{ slug: "utils", label: "Utilities" }],
    plugins,
    featured: [],
    ...overrides,
  };
}

const main = directory("main", [listing("acme/notes"), listing("acme/timer")], {
  featured: ["acme/timer"],
});
const team = directory("team", [listing("acme/timer", "Team timer"), listing("team/deploy")], {
  featured: ["team/deploy", "acme/timer"],
  categories: [
    { slug: "utils", label: "Tools" },
    { slug: "ops", label: "Operations" },
  ],
});

describe("mergeDirectories", () => {
  it("lists every host's plugins once, as the first host that has them lists them", () => {
    const merged = mergeDirectories([main, team])!;
    expect(merged.plugins.map(({ id, name }) => [id, name])).toEqual([
      ["acme/notes", "acme/notes"],
      ["acme/timer", "acme/timer"],
      ["team/deploy", "team/deploy"],
    ]);
  });

  it("features and files plugins the way any of the hosts do", () => {
    const merged = mergeDirectories([main, team])!;
    expect(merged.featured).toEqual(["acme/timer", "team/deploy"]);
    expect(merged.categories.map(({ slug, label }) => [slug, label])).toEqual([
      ["utils", "Utilities"],
      ["ops", "Operations"],
    ]);
  });

  it("is a single host's directory unchanged, and nothing before one has answered", () => {
    expect(mergeDirectories([main])).toBe(main);
    expect(mergeDirectories([])).toBeUndefined();
  });
});

describe("directoryFailures", () => {
  it("names a host that could not refresh, even while its earlier listings still show", () => {
    const directories = [
      { serverId: "laptop", pending: false, index: main, error: "Registry unavailable" },
      { serverId: "desk", pending: false, index: team },
      { serverId: "box", pending: true },
    ];
    expect(directoryFailures(directories)).toEqual([
      { serverId: "laptop", error: "Registry unavailable" },
    ]);
    expect(mergeDirectories(knownIndexes(directories))!.plugins).toHaveLength(3);
  });

  it("suppresses access_denied on non-manageable hosts while keeping other errors", () => {
    const directories: HostDirectory[] = [
      {
        serverId: "legacy-collab",
        canManage: false,
        pending: false,
        error: "Session is not authorized for plugin.registry.list.request",
        accessDenied: true,
      },
      {
        serverId: "owner-denied",
        canManage: true,
        pending: false,
        error: "Denied",
        accessDenied: true,
      },
      {
        serverId: "collab-network",
        canManage: false,
        pending: false,
        error: "Network error",
      },
    ];
    expect(directoryFailures(directories)).toEqual([
      { serverId: "owner-denied", error: "Denied" },
      { serverId: "collab-network", error: "Network error" },
    ]);
  });
});

describe("directoryAvailability", () => {
  it("reports available when any host has an index, is pending, or has a real error", () => {
    const collab = pluginHost("collab", [], { canManage: false });
    const owner = pluginHost("owner");
    expect(directoryAvailability([collab], [{ serverId: "collab", pending: true }])).toEqual({
      kind: "available",
    });
    expect(
      directoryAvailability(
        [collab],
        [{ serverId: "collab", canManage: false, pending: false, index: main }],
      ),
    ).toEqual({ kind: "available" });
    expect(
      directoryAvailability(
        [collab, owner],
        [
          {
            serverId: "collab",
            canManage: false,
            pending: false,
            error: "Denied",
            accessDenied: true,
          },
          { serverId: "owner", canManage: true, pending: false, error: "500" },
        ],
      ),
    ).toEqual({ kind: "available" });
  });

  it("reports requiresUpdateForReadAccess when only non-manageable hosts deny reads", () => {
    const collab = pluginHost("collab", [], { canManage: false });
    const offline = pluginHost("offline", [], { state: "offline", canManage: false });
    expect(
      directoryAvailability(
        [collab, offline],
        [
          {
            serverId: "collab",
            canManage: false,
            pending: false,
            error: "Session is not authorized for plugin.registry.list.request",
            accessDenied: true,
          },
        ],
      ),
    ).toEqual({ kind: "requiresUpdateForReadAccess" });
  });

  it("distinguishes loading, failed, offline, and genuinely unsupported (< v0.16.0) hosts", () => {
    const loading = pluginHost("loading", [], { state: "loading" });
    const connecting = pluginHost("connecting", [], { state: "connecting" });
    const failed = pluginHost("failed", [], { state: "failed", error: "Boom" });
    const offline = pluginHost("offline", [], { state: "offline" });
    const oldReady = pluginHost("old", [], { installs: { listings: false, sources: true } });
    const ancient = pluginHost("ancient", [], { state: "unsupported" });

    expect(directoryAvailability([loading], [])).toEqual({ kind: "loading" });
    expect(directoryAvailability([connecting], [])).toEqual({ kind: "loading" });
    expect(directoryAvailability([oldReady, loading], [])).toEqual({ kind: "loading" });
    expect(directoryAvailability([failed], [])).toEqual({ kind: "failed", hosts: [failed] });
    expect(directoryAvailability([offline], [])).toEqual({ kind: "offline" });
    expect(directoryAvailability([oldReady], [])).toEqual({ kind: "unsupported" });
    expect(directoryAvailability([ancient], [])).toEqual({ kind: "unsupported" });
  });
});

describe("directoryReader", () => {
  const answered = (serverId: string, index?: PluginListingIndex) => ({
    serverId,
    pending: false,
    index,
  });

  it("reads a listing from the first host that lists it, under that host's registry", () => {
    const directories = [answered("laptop", main), answered("desk", team)];
    expect(directoryReader(directories, "acme/timer")?.serverId).toBe("laptop");
    expect(directoryReader(directories, "team/deploy")).toMatchObject({
      serverId: "desk",
      listing: { name: "team/deploy" },
      registry: { name: "team" },
    });
  });

  it("waits for an earlier host instead of changing its answer later", () => {
    const directories = [{ serverId: "laptop", pending: true }, answered("desk", team)];
    expect(directoryReader(directories, "acme/timer")).toBeUndefined();
  });

  it("shows no listing before its reader is known", () => {
    const shownFrom = (desk: HostDirectory) => {
      const directories = [answered("laptop", directory("own", [])), desk, answered("box", main)];
      const shown = mergeDirectories(knownIndexes(directories))!.plugins;
      return shown.map(({ id, name }) => [name, directoryReader(directories, id)?.serverId]);
    };
    expect(shownFrom({ serverId: "desk", pending: true })).toEqual([]);
    expect(shownFrom(answered("desk", team))).toEqual([
      ["Team timer", "desk"],
      ["team/deploy", "desk"],
      ["acme/notes", "box"],
    ]);
  });

  it("reads an installed plugin's listing from its own host, when that host lists it", () => {
    const directories = [answered("laptop", main), answered("desk", team)];
    expect(directoryReader(directories, "acme/timer", "desk")).toMatchObject({
      serverId: "desk",
      listing: { name: "Team timer" },
      registry: { name: "team" },
    });
    expect(directoryReader(directories, "acme/notes", "desk")?.serverId).toBe("laptop");
    expect(directoryReader(directories, "acme/timer", "offline")?.serverId).toBe("laptop");
  });

  it("asks the first host about a listing no directory has", () => {
    const directories = [answered("laptop", main), answered("desk")];
    expect(directoryReader(directories, "acme/unknown")?.serverId).toBe("laptop");
    expect(directoryReader([], "acme/unknown")).toBeUndefined();
  });

  it("skips denied non-manageable hosts when choosing a reader for an unknown listing", () => {
    const directories: HostDirectory[] = [
      {
        serverId: "legacy-collab",
        canManage: false,
        pending: false,
        error: "Denied",
        accessDenied: true,
      },
      answered("desk", main),
    ];
    expect(directoryReader(directories, "acme/unknown")?.serverId).toBe("desk");
    expect(directoryReader([directories[0]!], "acme/unknown")).toBeUndefined();
  });
});
