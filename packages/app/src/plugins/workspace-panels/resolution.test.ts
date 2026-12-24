import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { InstalledPlugin } from "../types";
import { resolvePluginWorkspacePanel } from "./resolution";

function installed(): InstalledPlugin {
  return {
    id: "review",
    serverId: "host-1",
    clientBundle: "bundle",
    lifetime: new AbortController(),
    locale: "en",
    i18n: new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} }),
    queryClient: new QueryClient(),
    paseo: {} as InstalledPlugin["paseo"],
    invoke: async () => undefined,
    subscribe: () => {
      throw new Error("Subscriptions are not used here");
    },
    cleanup: () => {},
    settingsScreens: [],
    surfaces: [],
    sidebarViews: [],
    sidebarItems: { header: [], footer: [] },
    legacySidebarItems: [],
    workspaceRowBadgeItems: [],
    filePanels: [],
    composerItems: [],
    composerPillItems: [],
    newWorkspaceItems: [],
    workspacePanels: [
      {
        id: "details",
        title: "Details",
        icon: "Scan",
        context: "workspace",
        locations: ["workspace"],
        Component: () => null,
      },
    ],
    actions: [],
    keybindings: [],
    commandCenterItems: [],
    clientSlashCommands: [],
    assistantSelectionActions: [],
    attachmentSources: [],
    themes: [],
    timelineTransformers: [],
    timelineRenderers: [],
    notificationOpenHandlers: [],
    chatFooterItems: [],
  };
}

describe("plugin workspace panel resolution", () => {
  it("resolves only the exact plugin, panel, and context", () => {
    const plugin = installed();
    expect(
      resolvePluginWorkspacePanel(plugin, {
        kind: "plugin",
        pluginId: "review",
        panelId: "details",
        context: "workspace",
      })?.title,
    ).toBe("Details");
    expect(
      resolvePluginWorkspacePanel(plugin, {
        kind: "plugin",
        pluginId: "review",
        panelId: "details",
        context: "agent",
        agentId: "agent-1",
      }),
    ).toBeNull();
  });

  it("returns unavailable after the installation disappears", () => {
    expect(
      resolvePluginWorkspacePanel(null, {
        kind: "plugin",
        pluginId: "review",
        panelId: "details",
        context: "workspace",
      }),
    ).toBeNull();
  });
});
