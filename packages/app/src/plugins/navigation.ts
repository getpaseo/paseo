import { buildPluginSettingsRoute } from "./settings/routes";
import { router } from "expo-router";
import { createContext, createElement, useCallback, useContext, type ReactNode } from "react";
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

function pushPluginScreenRoute(input: {
  serverId: string;
  pluginId: string;
  screenId: string;
  params?: PluginScreenParams;
  navigate?: (route: string) => void;
  rememberHost?: (contributionId: string, serverId: string) => void;
}): void {
  const {
    serverId,
    pluginId,
    screenId,
    params,
    navigate,
    rememberHost = rememberPluginContributionHost,
  } = input;
  rememberHost(pluginScreensHostKey(pluginId), serverId);
  usePanelStore.getState().showMobileAgent();
  const route = buildPluginSurfaceRoute(
    serverId,
    pluginId,
    { kind: "surface", id: screenId },
    params,
  );
  if (navigate) {
    navigate(route);
  } else {
    router.push(route);
  }
}

/** Opens a screen the app already resolved, such as a recent screen picked in the switcher. */
export function navigateToPluginScreen(input: {
  serverId: string;
  pluginId: string;
  screenId: string;
  params: PluginScreenParams;
}): void {
  pushPluginScreenRoute(input);
}

export function openPluginScreen(input: {
  plugin: InstalledPlugin;
  screen: PluginOpenScreenInput;
  beforeNavigate?: () => void;
  navigate?: (route: string) => void;
  rememberHost?: (contributionId: string, serverId: string) => void;
}): void {
  const { plugin, screen, beforeNavigate, navigate, rememberHost } = input;
  const { screenId, params } = parsePluginOpenScreenInput(plugin, screen);
  beforeNavigate?.();
  pushPluginScreenRoute({
    serverId: plugin.serverId,
    pluginId: plugin.id,
    screenId,
    params,
    navigate,
    rememberHost,
  });
}

export type PluginNavigationRoute = string | ReturnType<typeof buildPluginSettingsRoute>;

const PluginNavigateContext = createContext<((route: PluginNavigationRoute) => void) | undefined>(
  undefined,
);

/** Supplies a boundary navigation handler for tests or hosts outside the root router. */
export function PluginNavigateProvider({
  navigate,
  children,
}: {
  navigate?: (route: PluginNavigationRoute) => void;
  children: ReactNode;
}) {
  return createElement(PluginNavigateContext.Provider, { value: navigate }, children);
}

export function usePluginNavigate(): ((route: PluginNavigationRoute) => void) | undefined {
  return useContext(PluginNavigateContext);
}

export function usePluginOpenScreen(
  plugin: InstalledPlugin | null,
): (input: PluginOpenScreenInput) => void {
  const navigate = usePluginNavigate();
  return useCallback(
    (screen: PluginOpenScreenInput) => {
      if (!plugin) throw new Error("Plugin is unavailable");
      openPluginScreen({ plugin, screen, navigate });
    },
    [navigate, plugin],
  );
}

export function createPluginNavigation(
  input: {
    serverId: string;
    workspaceId: string | null;
  },
  deps?: {
    navigate?: (route: PluginNavigationRoute) => void;
    rememberHost?: (contributionId: string, serverId: string) => void;
    /** Closes what covers the app. Runs once a destination is accepted, before going there. */
    beforeNavigate?: () => void;
  },
): PluginNavigation {
  const { serverId, workspaceId } = input;
  const navigate = deps?.navigate;
  const beforeNavigate = deps?.beforeNavigate;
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
      beforeNavigate?.();
      usePanelStore.getState().showMobileAgent();
      const route = buildPluginSettingsRoute(serverId, pluginId, screenId);
      if (navigate) {
        navigate(route);
      } else {
        router.push(route);
      }
    },
    openSurface(pluginId, surfaceId, params) {
      beforeNavigate?.();
      pushPluginScreenRoute({
        serverId,
        pluginId,
        screenId: surfaceId,
        params,
        navigate,
        rememberHost,
      });
    },
    openWorkspacePanel(pluginId, panelId, location, resolved) {
      if (!workspaceId) throw new Error("No active workspace");
      beforeNavigate?.();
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
      beforeNavigate?.();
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
