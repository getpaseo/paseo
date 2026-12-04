import { buildPluginSettingsRoute } from "./settings/routes";
import { router } from "expo-router";
import { useCallback } from "react";
import type {
  PluginOpenScreenInput,
  PluginPanelLocation,
  PluginScreenParams,
} from "@getpaseo/plugin/client";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { pluginScreensHostKey, rememberPluginContributionHost } from "./contribution-host";
import { buildPluginSurfaceRoute } from "./routes";
import { parsePluginOpenScreenInput } from "./surface-contribution";
import type { InstalledPlugin } from "./types";
import type { PluginNavigation } from "./actions";

function pushPluginScreenRoute(
  serverId: string,
  pluginId: string,
  screenId: string,
  params?: PluginScreenParams,
): void {
  rememberPluginContributionHost(pluginScreensHostKey(pluginId), serverId);
  router.push(
    buildPluginSurfaceRoute(serverId, pluginId, { kind: "surface", id: screenId }, params),
  );
}

export function openPluginScreen(
  plugin: InstalledPlugin,
  input: PluginOpenScreenInput,
  options?: { beforeNavigate?: () => void },
): void {
  const { screenId, params } = parsePluginOpenScreenInput(plugin, input);
  options?.beforeNavigate?.();
  pushPluginScreenRoute(plugin.serverId, plugin.id, screenId, params);
}

export function usePluginOpenScreen(
  plugin: InstalledPlugin | null,
): (input: PluginOpenScreenInput) => void {
  return useCallback(
    (input: PluginOpenScreenInput) => {
      if (!plugin) throw new Error("Plugin is unavailable");
      openPluginScreen(plugin, input);
    },
    [plugin],
  );
}

export function createPluginNavigation(input: {
  serverId: string;
  workspaceId: string | null;
}): PluginNavigation {
  const { serverId, workspaceId } = input;
  function placement(location: PluginPanelLocation) {
    if (location !== "explorer") return undefined;
    if (!workspaceId) throw new Error("No active workspace");
    const workspaceKey = `${serverId}:${workspaceId}`;
    const paneId = useWorkspaceLayoutStore.getState().showExplorerSidebar(workspaceKey);
    if (!paneId) throw new Error("Explorer is unavailable");
    return { mode: "pane" as const, paneId };
  }
  return {
    openSettings(pluginId, screenId) {
      router.push(buildPluginSettingsRoute(serverId, pluginId, screenId));
    },
    openSurface(pluginId, surfaceId, params) {
      pushPluginScreenRoute(serverId, pluginId, surfaceId, params);
    },
    openWorkspacePanel(pluginId, panelId, location) {
      if (!workspaceId) throw new Error("No active workspace");
      navigateToWorkspace({
        serverId,
        workspaceId,
        target: { kind: "plugin", pluginId, panelId, context: "workspace" },
        placement: placement(location),
      });
    },
    openAgentPanel(pluginId, panelId, agentId, location) {
      if (!workspaceId) throw new Error("No active workspace");
      navigateToWorkspace({
        serverId,
        workspaceId,
        target: { kind: "plugin", pluginId, panelId, context: "agent", agentId },
        placement: placement(location),
      });
    },
  };
}
