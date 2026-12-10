import { buildPluginSettingsRoute } from "./settings/routes";
import { router } from "expo-router";
import { useCallback } from "react";
import type {
  PluginOpenScreenInput,
  PluginPanelLocation,
  PluginScreenParams,
} from "@getpaseo/plugin/client";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { usePanelStore } from "@/stores/panel-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { pluginScreensHostKey, rememberPluginContributionHost } from "./contribution-host";
import { buildPluginSurfaceRoute } from "./routes";
import { parsePluginOpenScreenInput } from "./surface-contribution";
import type { InstalledPlugin } from "./types";
import type { PluginNavigation } from "./actions";

function dismissMobileSidebarDrawer(): void {
  usePanelStore.getState().showMobileAgent();
}

function pushPluginScreenRoute(input: {
  serverId: string;
  pluginId: string;
  screenId: string;
  params?: PluginScreenParams;
  navigate?: (route: string) => void;
  dismissMobileSidebar?: () => void;
  rememberHost?: (contributionId: string, serverId: string) => void;
}): void {
  const {
    serverId,
    pluginId,
    screenId,
    params,
    navigate = router.push,
    dismissMobileSidebar = dismissMobileSidebarDrawer,
    rememberHost = rememberPluginContributionHost,
  } = input;
  rememberHost(pluginScreensHostKey(pluginId), serverId);
  dismissMobileSidebar();
  navigate(buildPluginSurfaceRoute(serverId, pluginId, { kind: "surface", id: screenId }, params));
}

export function openPluginScreen(input: {
  plugin: InstalledPlugin;
  screen: PluginOpenScreenInput;
  beforeNavigate?: () => void;
  navigate?: (route: string) => void;
  dismissMobileSidebar?: () => void;
  rememberHost?: (contributionId: string, serverId: string) => void;
}): void {
  const { plugin, screen, beforeNavigate, navigate, dismissMobileSidebar, rememberHost } = input;
  const { screenId, params } = parsePluginOpenScreenInput(plugin, screen);
  beforeNavigate?.();
  pushPluginScreenRoute({
    serverId: plugin.serverId,
    pluginId: plugin.id,
    screenId,
    params,
    navigate,
    dismissMobileSidebar,
    rememberHost,
  });
}

export function usePluginOpenScreen(
  plugin: InstalledPlugin | null,
): (input: PluginOpenScreenInput) => void {
  return useCallback(
    (screen: PluginOpenScreenInput) => {
      if (!plugin) throw new Error("Plugin is unavailable");
      openPluginScreen({ plugin, screen });
    },
    [plugin],
  );
}

export type PluginNavigationRoute = string | ReturnType<typeof buildPluginSettingsRoute>;

export function createPluginNavigation(
  input: {
    serverId: string;
    workspaceId: string | null;
  },
  deps?: {
    navigate?: (route: PluginNavigationRoute) => void;
    dismissMobileSidebar?: () => void;
    rememberHost?: (contributionId: string, serverId: string) => void;
  },
): PluginNavigation {
  const { serverId, workspaceId } = input;
  const navigate = deps?.navigate ?? router.push;
  const dismissMobileSidebar = deps?.dismissMobileSidebar ?? dismissMobileSidebarDrawer;
  const rememberHost = deps?.rememberHost;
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
      dismissMobileSidebar();
      navigate(buildPluginSettingsRoute(serverId, pluginId, screenId));
    },
    openSurface(pluginId, surfaceId, params) {
      pushPluginScreenRoute({
        serverId,
        pluginId,
        screenId: surfaceId,
        params,
        navigate,
        dismissMobileSidebar,
        rememberHost,
      });
    },
    openWorkspacePanel(pluginId, panelId, location, resolved) {
      if (!workspaceId) throw new Error("No active workspace");
      navigateToWorkspace({
        serverId,
        workspaceId,
        target: {
          kind: "plugin",
          pluginId,
          panelId,
          context: "workspace",
          ...(resolved?.params !== undefined ? { params: resolved.params } : {}),
          ...(resolved?.identityKey !== undefined ? { identityKey: resolved.identityKey } : {}),
        },
        placement: placement(location),
      });
    },
    openAgentPanel(pluginId, panelId, agentId, location, resolved) {
      if (!workspaceId) throw new Error("No active workspace");
      navigateToWorkspace({
        serverId,
        workspaceId,
        target: {
          kind: "plugin",
          pluginId,
          panelId,
          context: "agent",
          agentId,
          ...(resolved?.params !== undefined ? { params: resolved.params } : {}),
          ...(resolved?.identityKey !== undefined ? { identityKey: resolved.identityKey } : {}),
        },
        placement: placement(location),
      });
    },
  };
}
