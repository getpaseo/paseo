import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { emptyPluginContributions } from "../empty-contributions";
import { createMutableServerChannel, createServerPaseoApi } from "../server-channel";
import { createPluginSubscribe } from "../subscriptions";
import type { InstalledPlugin } from "../types";
import {
  hasLoadingPluginCatalog,
  parseSidebarViewSelection,
  resolveSidebarView,
  sidebarViews,
} from "./catalog";

function installed(serverId: string, id = "project-groups", views = ["groups"]): InstalledPlugin {
  const lifetime = new AbortController();
  const channel = createMutableServerChannel(serverId);
  return {
    ...emptyPluginContributions(),
    id,
    serverId,
    lifetime,
    locale: "en",
    i18n: new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} }),
    clientBundle: "bundle",
    queryClient: new QueryClient(),
    paseo: createServerPaseoApi({ channel, signal: lifetime.signal }),
    invoke: async () => undefined,
    subscribe: createPluginSubscribe({ channel, pluginId: id, lifetime: lifetime.signal }),
    cleanup: () => lifetime.abort(),
    sidebarViews: views.map((viewId) => ({ id: viewId, title: viewId, Component: () => null })),
  };
}

describe("sidebarViews", () => {
  it("keeps a view per host in local, configured, then installation order", () => {
    const remote = installed("srv_a");
    const local = installed("srv_b", "project-groups", ["groups", "favorites"]);
    const views = sidebarViews(
      [remote, installed("srv_d"), local, installed("srv_c"), remote, installed("srv_e")],
      {
        hosts: [{ serverId: "srv_c" }, { serverId: "srv_a" }, { serverId: "srv_b" }],
        localServerId: "srv_b",
      },
    );

    expect(views.map((view) => view.id)).toEqual([
      "srv_b/project-groups/groups",
      "srv_b/project-groups/favorites",
      "srv_c/project-groups/groups",
      "srv_a/project-groups/groups",
      "srv_d/project-groups/groups",
      "srv_e/project-groups/groups",
    ]);
  });
});

describe("resolveSidebarView", () => {
  it("pins qualified selections and prefers the local host only for legacy selections", () => {
    const remote = installed("srv_a");
    const local = installed("srv_b");
    const views = sidebarViews([remote, local]);
    expect(resolveSidebarView(views, "default")).toBeUndefined();
    expect(resolveSidebarView(views, "srv_a/project-groups/groups", "srv_b")?.plugin).toBe(remote);
    expect(resolveSidebarView(views, "srv_b/project-groups/groups")?.plugin).toBe(local);
    expect(
      resolveSidebarView(sidebarViews([remote]), "srv_b/project-groups/groups"),
    ).toBeUndefined();
    expect(resolveSidebarView(views, "project-groups/groups", "srv_b")?.plugin).toBe(local);
    expect(resolveSidebarView(views, "project-groups/groups")?.plugin).toBe(remote);
    expect(resolveSidebarView(views, "project-groups/groups", "missing")?.plugin).toBe(remote);
  });
});

describe("parseSidebarViewSelection", () => {
  it("preserves scoped plugin names in both stored formats", () => {
    const legacyId = "@scope/plugin/view";
    expect(parseSidebarViewSelection(legacyId)).toEqual({ serverId: null, legacyId });
    expect(parseSidebarViewSelection(`srv_b/${legacyId}`)).toEqual({ serverId: "srv_b", legacyId });
    for (const invalid of ["", "default", "invalid"]) {
      expect(parseSidebarViewSelection(invalid)).toBeNull();
    }
  });
});

describe("hasLoadingPluginCatalog", () => {
  it("only waits for the selected host after the host registry loads", () => {
    const input: Parameters<typeof hasLoadingPluginCatalog>[0] = {
      hostRegistryLoaded: true,
      hosts: [{ serverId: "srv_a" }, { serverId: "srv_b" }],
      getConnectionStatus: () => "online",
      getCatalogStatus: (id) => (id === "srv_a" ? "loading" : "ready"),
    };
    expect(hasLoadingPluginCatalog({ ...input, selection: "srv_a/plugin/view" })).toBe(true);
    expect(hasLoadingPluginCatalog({ ...input, selection: "srv_b/plugin/view" })).toBe(false);
    expect(hasLoadingPluginCatalog({ ...input, selection: "removed/plugin/view" })).toBe(false);
    expect(hasLoadingPluginCatalog({ ...input, selection: "plugin/view" })).toBe(true);
    expect(
      hasLoadingPluginCatalog({
        ...input,
        hostRegistryLoaded: false,
        selection: "removed/plugin/view",
      }),
    ).toBe(true);
    for (const status of ["offline", "disconnected", "error"] as const) {
      expect(
        hasLoadingPluginCatalog({
          ...input,
          selection: "srv_a/plugin/view",
          getConnectionStatus: () => status,
        }),
      ).toBe(false);
    }
  });
});
