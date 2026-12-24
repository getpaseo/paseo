import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { QueryClient } from "@tanstack/react-query";
import {
  groupPluginSidebarItems,
  scopePluginSidebarFooterGroup,
  type PluginFooterSidebarGroup,
  type PluginSidebarGroup,
} from "@/plugins/sidebar-groups";
import type { InstalledPlugin, PluginSidebarSection } from "@/plugins/types";

/**
 * Registers one sidebar contribution on an `InstalledPlugin` in the requested section and
 * derives its group through `groupPluginSidebarItems`, keeping fixture setup aligned with runtime.
 */
function createSidebarPlugin(input: {
  pluginId: string;
  contributionId: string;
  section: PluginSidebarSection;
  presentation?: "icon";
}): InstalledPlugin {
  const item = {
    id: input.contributionId,
    title: input.contributionId,
    Component: () => null,
    presentation: input.presentation,
  };
  return {
    id: input.pluginId,
    cleanup: () => undefined,
    serverId: "test-host",
    clientBundle: "test-bundle",
    lifetime: new AbortController(),
    locale: "en",
    i18n: new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} }),
    queryClient: new QueryClient(),
    paseo: createPaseoApi(
      new DaemonClient({
        url: "ws://127.0.0.1:1",
        clientId: `sidebar-test-${input.pluginId}-${input.contributionId}`,
        reconnect: { enabled: false },
      }),
    ),
    invoke: async () => undefined,
    subscribe: () => {
      throw new Error("Subscriptions are not used here");
    },
    settingsScreens: [],
    surfaces: [],
    sidebarViews: [],
    sidebarItems: {
      header: input.section === "header" ? [item] : [],
      footer: input.section === "footer" ? [item] : [],
    },
    legacySidebarItems: [],
    workspaceRowBadgeItems: [],
    filePanels: [],
    composerItems: [],
    composerPillItems: [],
    newWorkspaceItems: [],
    workspacePanels: [],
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

export function testHeaderSidebarGroup(
  pluginId: string,
  contributionId: string,
): PluginSidebarGroup {
  const plugin = createSidebarPlugin({ pluginId, contributionId, section: "header" });
  const group = groupPluginSidebarItems([plugin], "header")[0];
  if (!group) throw new Error(`Missing header sidebar group for ${pluginId}:${contributionId}`);
  return group;
}

export function testFooterSidebarGroup(
  pluginId: string,
  contributionId: string,
  presentation?: "icon",
): PluginFooterSidebarGroup {
  const plugin = createSidebarPlugin({
    pluginId,
    contributionId,
    section: "footer",
    presentation,
  });
  const group = groupPluginSidebarItems([plugin], "footer")[0];
  if (!group) throw new Error(`Missing footer sidebar group for ${pluginId}:${contributionId}`);
  return scopePluginSidebarFooterGroup(group, null);
}
