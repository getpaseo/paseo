import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import type { NavigateToWorkspaceInput } from "@/stores/navigation-active-workspace-store";
import { parseServerIdFromPathname } from "@/utils/host-routes";
import { isHttpUrl } from "@/utils/http-url";

interface HostNavigationOwner {
  browserAvailable: boolean;
  isHostRegistered(serverId: string): boolean;
  openAgent(input: { serverId: string; agentId: string }): string;
  openWorkspace(input: NavigateToWorkspaceInput): string;
  resolveWorkspace(input: { serverId: string; workspaceId: string }): string | null;
  createBrowser(input: { initialUrl: string }): { browserId: string };
  focusHost(serverId: string): void;
}

export function createPluginHostNavigation(
  serverId: string,
  owner: HostNavigationOwner,
): NonNullable<PluginSurfaceProps["navigation"]> {
  const focusRouteHost = (route: string) => {
    const destinationServerId = parseServerIdFromPathname(route);
    if (destinationServerId && owner.isHostRegistered(destinationServerId)) {
      owner.focusHost(destinationServerId);
    }
  };

  return {
    supportsFocusHost: true,
    openAgent: ({ agentId, serverId: targetServerId, focusHost }) => {
      const route = owner.openAgent({ serverId: targetServerId ?? serverId, agentId });
      if (focusHost) focusRouteHost(route);
    },
    openWorkspace: ({ workspaceId, serverId: targetServerId, focusHost }) => {
      const route = owner.openWorkspace({ serverId: targetServerId ?? serverId, workspaceId });
      if (focusHost) focusRouteHost(route);
    },
    openBrowser: owner.browserAvailable
      ? ({ url, workspaceId, serverId: targetServerId }) => {
          if (!isHttpUrl(url)) throw new Error("Only absolute HTTP(S) URLs are supported.");
          if (!workspaceId.trim()) throw new Error("workspaceId is required.");
          const destinationServerId = targetServerId ?? serverId;
          const destinationWorkspaceId = owner.resolveWorkspace({
            serverId: destinationServerId,
            workspaceId,
          });
          if (!destinationWorkspaceId)
            throw new Error("Workspace is unavailable on the requested host.");
          const { browserId } = owner.createBrowser({ initialUrl: url });
          owner.openWorkspace({
            serverId: destinationServerId,
            workspaceId: destinationWorkspaceId,
            target: { kind: "browser", browserId },
          });
        }
      : undefined,
  };
}

type PluginHostNavigation = NonNullable<PluginSurfaceProps["navigation"]>;

/**
 * Runs `onNavigate` (close the popover, dismiss the compact sidebar) after each navigation that
 * succeeds. A rejected target throws before it, so the plugin can show the error where it is.
 */
export function closingOnNavigate(
  navigation: PluginHostNavigation,
  onNavigate: () => void,
): PluginHostNavigation {
  const { openBrowser } = navigation;
  return {
    supportsFocusHost: navigation.supportsFocusHost,
    openAgent: (input) => {
      navigation.openAgent(input);
      onNavigate();
    },
    openWorkspace: (input) => {
      navigation.openWorkspace(input);
      onNavigate();
    },
    openBrowser: openBrowser
      ? (input) => {
          openBrowser(input);
          onNavigate();
        }
      : undefined,
  };
}
