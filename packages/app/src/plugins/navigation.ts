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
import {
  legacySidebarItemHostKey,
  pluginScreensHostKey,
  rememberPluginContributionHost,
} from "./contribution-host";
import { buildPluginSurfaceRoute } from "./routes";
import {
  parsePluginOpenScreenInput,
  type PluginSurfaceContributionIdentity,
} from "./surface-contribution";
import type { InstalledPlugin } from "./types";
import type { PluginNavigation } from "./actions";

export function openPluginSurface(input: {
  serverId: string;
  pluginId: string;
  identity: PluginSurfaceContributionIdentity;
  params?: PluginScreenParams;
  navigate?: (route: string) => void;
  rememberHost?: (contributionId: string, serverId: string) => void;
}): void {
  const {
    serverId,
    pluginId,
    identity,
    params,
    navigate,
    rememberHost = rememberPluginContributionHost,
  } = input;
  rememberHost(
    identity.kind === "sidebar"
      ? legacySidebarItemHostKey(pluginId, identity.id)
      : pluginScreensHostKey(pluginId),
    serverId,
  );
  usePanelStore.getState().showMobileAgent();
  const route = buildPluginSurfaceRoute(serverId, pluginId, identity, params);
  if (navigate) {
    navigate(route);
  } else {
    router.push(route);
  }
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
  openPluginSurface({
    serverId: plugin.serverId,
    pluginId: plugin.id,
    identity: { kind: "surface", id: screenId },
    params,
    navigate,
    rememberHost,
  });
}

const PluginNavigateContext = createContext<((route: string) => void) | undefined>(undefined);

/** Supplies a boundary navigation handler for tests or hosts outside the root router. */
export function PluginNavigateProvider({
  navigate,
  children,
}: {
  navigate?: (route: string) => void;
  children: ReactNode;
}) {
  return createElement(PluginNavigateContext.Provider, { value: navigate }, children);
}

export function usePluginNavigate(): ((route: string) => void) | undefined {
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

export type PluginNavigationRoute = string | ReturnType<typeof buildPluginSettingsRoute>;

export function createPluginNavigation(
  input: {
    serverId: string;
    workspaceId: string | null;
  },
  deps?: {
    navigate?: (route: PluginNavigationRoute) => void;
    rememberHost?: (contributionId: string, serverId: string) => void;
  },
): PluginNavigation {
  const { serverId, workspaceId } = input;
  const navigate = deps?.navigate;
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
      usePanelStore.getState().showMobileAgent();
      const route = buildPluginSettingsRoute(serverId, pluginId, screenId);
      if (navigate) {
        navigate(route);
      } else {
        router.push(route);
      }
    },
    openSurface(pluginId, surfaceId, params) {
      openPluginSurface({
        serverId,
        pluginId,
        identity: { kind: "surface", id: surfaceId },
        params,
        navigate,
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
