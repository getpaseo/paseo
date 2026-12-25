import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { InstalledPlugin } from "./types";
import {
  legacySidebarItemHostKey,
  pluginScreensHostKey,
  rememberPluginContributionHost,
} from "./contribution-host";
import {
  groupPluginSidebarItems,
  isPluginSidebarFooterIcon,
  scopePluginSidebarFooterGroup,
  selectPluginSidebarTarget,
} from "./sidebar-groups";
import { emptyPluginContributions } from "./empty-contributions";

function installed(
  serverId: string,
  contributionId = "main",
  legacySidebarItems: InstalledPlugin["legacySidebarItems"] = [],
  pluginId = "example",
): InstalledPlugin {
  return {
    ...emptyPluginContributions(),
    id: pluginId,
    cleanup: () => undefined,
    serverId,
    clientBundle: serverId,
    lifetime: new AbortController(),
    locale: "en",
    i18n: new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} }),
    queryClient: new QueryClient(),
    paseo: {} as InstalledPlugin["paseo"],
    invoke: async () => undefined,
    subscribe: () => {
      throw new Error("Subscriptions are not used here");
    },
    surfaces: [{ id: "surface", title: "Surface", Component: () => null }],
    sidebarItems: {
      header: [{ id: contributionId, title: "Example", Component: () => null }],
      footer: [{ id: "status", title: "Status", Component: () => null }],
    },
    legacySidebarItems,
  };
}

describe("groupPluginSidebarItems", () => {
  it("coalesces the same plugin contribution across hosts", () => {
    const groups = groupPluginSidebarItems([installed("host-a"), installed("host-b")], "header");

    expect(groups).toHaveLength(1);
    expect(groups[0]?.targets.map((target) => target.plugin.serverId)).toEqual([
      "host-a",
      "host-b",
    ]);
  });

  it("keeps different contribution ids separate", () => {
    const groups = groupPluginSidebarItems(
      [installed("host-a", "main"), installed("host-b", "settings")],
      "header",
    );

    expect(groups.map((group) => group.key)).toEqual([
      "example/sidebar/main",
      "example/sidebar/settings",
    ]);
  });

  it("keeps a legacy addSidebarItem as its own kind, with its icon, in the header only", () => {
    const legacy = [{ id: "entry", title: "Legacy", icon: "Blocks", surface: "surface" }];
    const plugins = [installed("host-a", "main", legacy), installed("host-b", "main", legacy)];
    const [legacyGroup, itemGroup] = groupPluginSidebarItems(plugins, "header");

    expect(legacyGroup).toMatchObject({ kind: "legacy", title: "Legacy", icon: "Blocks" });
    expect(legacyGroup?.targets.map((target) => target.plugin.serverId)).toEqual([
      "host-a",
      "host-b",
    ]);
    expect(itemGroup?.kind).toBe("item");
    expect(groupPluginSidebarItems(plugins, "footer").map((group) => group.kind)).toEqual(["item"]);
  });

  it("groups only the requested section", () => {
    const groups = groupPluginSidebarItems([installed("host-a")], "footer");

    expect(groups.map((group) => group.key)).toEqual(["example/sidebar-footer/status"]);
    expect(isPluginSidebarFooterIcon(scopePluginSidebarFooterGroup(groups[0]!, null))).toBe(false);
  });
});

describe("selectPluginSidebarTarget", () => {
  const legacy = [{ id: "entry", title: "Legacy", icon: "Blocks", surface: "surface" }];

  function hostsOf(section: "header" | "footer", pluginId: string) {
    const plugins = ["host-a", "host-b"].map((serverId) =>
      installed(serverId, "main", legacy, pluginId),
    );
    return groupPluginSidebarItems(plugins, section).map(
      (group) => selectPluginSidebarTarget(group, null).plugin.serverId,
    );
  }

  it("prefers the current route's host", () => {
    const [group] = groupPluginSidebarItems([installed("host-a"), installed("host-b")], "footer");
    expect(selectPluginSidebarTarget(group!, "host-b").plugin.serverId).toBe("host-b");
  });

  it("with preferRemembered, keeps the host picked on the plugin's screen over the route's", () => {
    const [group] = groupPluginSidebarItems(
      [
        installed("host-a", "main", [], "prefer-remembered"),
        installed("host-b", "main", [], "prefer-remembered"),
      ],
      "footer",
    );
    rememberPluginContributionHost(pluginScreensHostKey("prefer-remembered"), "host-a");
    // The route is on host-b (an agent there was just opened from the screen): the row stays on
    // the host the screen was last shown on.
    expect(selectPluginSidebarTarget(group!, "host-b", undefined, true).plugin.serverId).toBe(
      "host-a",
    );
    // Nothing remembered: the route's host, as before.
    expect(selectPluginSidebarTarget(group!, "host-b", new Map(), true).plugin.serverId).toBe(
      "host-b",
    );
    // A remembered host that no longer contributes falls through to the route.
    expect(
      selectPluginSidebarTarget(
        group!,
        "host-b",
        new Map([["prefer-remembered/screens", "host-gone"]]),
        true,
      ).plugin.serverId,
    ).toBe("host-b");
  });

  it("scopes footer presentation and rendering to the route host before the remembered host", () => {
    const rowHost = installed("row-host", "main", [], "mixed-footer");
    const iconHost = installed("icon-host", "main", [], "mixed-footer");
    iconHost.sidebarItems.footer[0].presentation = "icon";
    const [group] = groupPluginSidebarItems([iconHost, rowHost], "footer");
    rememberPluginContributionHost(pluginScreensHostKey("mixed-footer"), "icon-host");

    const routed = scopePluginSidebarFooterGroup(group, "row-host");
    expect(isPluginSidebarFooterIcon(routed)).toBe(false);
    expect(routed.target.plugin.serverId).toBe("row-host");

    const remembered = scopePluginSidebarFooterGroup(group, null);
    expect(isPluginSidebarFooterIcon(remembered)).toBe(true);
    expect(remembered.target.plugin.serverId).toBe("icon-host");
  });

  it("carries the host picked on any of a plugin's screens to all its items, but not legacy rows", () => {
    expect(hostsOf("header", "screens")).toEqual(["host-a", "host-a"]);
    rememberPluginContributionHost(pluginScreensHostKey("screens"), "host-b");
    // Header: the legacy row keeps its own host; the item follows the screens' host.
    expect(hostsOf("header", "screens")).toEqual(["host-a", "host-b"]);
    expect(hostsOf("footer", "screens")).toEqual(["host-b"]);
    expect(hostsOf("footer", "other")).toEqual(["host-a"]);
  });

  it("keeps a legacy row's host under its own key", () => {
    rememberPluginContributionHost(legacySidebarItemHostKey("legacy-row", "entry"), "host-b");
    expect(hostsOf("header", "legacy-row")).toEqual(["host-b", "host-a"]);
  });
});
