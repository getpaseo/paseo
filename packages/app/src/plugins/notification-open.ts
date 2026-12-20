import type {
  PluginCommandCapabilities,
  PluginNotificationOpenContext,
  PluginNotificationOpenEvent,
} from "@getpaseo/plugin/client";
import type { NotificationOpenTarget } from "@/notification-open/model";
import { buildHostRootRoute, parseServerIdFromPathname } from "@/utils/host-routes";
import { createPluginCapabilities } from "./actions";
import { cloneAndFreeze } from "./freeze";
import { waitForPluginInstallation, type PluginInstallationRegistry } from "./installation-lookup";
import { buildPluginSurfaceRoute, parsePluginScreenParams } from "./routes";
import type { InstalledPlugin } from "./types";

export type PluginNotificationTarget = Extract<NotificationOpenTarget, { kind: "plugin" }>;

export type PluginNotificationOpenRegistry = PluginInstallationRegistry;

export interface PluginNotificationOpenDependencies {
  registry: PluginNotificationOpenRegistry;
  timeoutMs?: number;
  createCapabilities?: (plugin: InstalledPlugin) => PluginCommandCapabilities;
  isHostRegistered?: (serverId: string) => boolean;
  focusHost?: (serverId: string) => void;
  openAgent: (input: { serverId: string; agentId: string }) => string | void;
  openWorkspace: (input: { serverId: string; workspaceId: string }) => string | void;
  openRoute: (route: string) => void;
  onError?: (error: unknown, context: { serverId: string; pluginId: string }) => void;
}

function applyDeclarativeFallback(
  target: PluginNotificationTarget,
  deps: Pick<PluginNotificationOpenDependencies, "openAgent" | "openWorkspace" | "openRoute">,
): void {
  const open = target.open;
  if (open?.type === "agent" && "agentId" in open) {
    deps.openAgent({ serverId: target.serverId, agentId: open.agentId });
    return;
  }
  if (open?.type === "workspace" && "workspaceId" in open) {
    deps.openWorkspace({ serverId: target.serverId, workspaceId: open.workspaceId });
    return;
  }
  if (open?.type === "screen" && "screenId" in open) {
    try {
      const params = parsePluginScreenParams(open.params);
      deps.openRoute(
        buildPluginSurfaceRoute(
          target.serverId,
          target.pluginId,
          { kind: "surface", id: open.screenId },
          params,
        ),
      );
      return;
    } catch {
      // Fall back to host root route if params are malformed.
    }
  }
  deps.openRoute(buildHostRootRoute(target.serverId));
}

export async function openPluginNotification(
  target: PluginNotificationTarget,
  deps: PluginNotificationOpenDependencies,
): Promise<void> {
  const registry = deps.registry;
  const plugin = await waitForPluginInstallation(
    registry,
    target.serverId,
    target.pluginId,
    deps.timeoutMs,
  );

  if (plugin && plugin.notificationOpenHandlers.length > 0) {
    const capabilities =
      deps.createCapabilities?.(plugin) ??
      createPluginCapabilities(plugin, {
        openSettings(pluginId, screenId) {
          deps.openRoute(
            `/settings/hosts/${encodeURIComponent(plugin.serverId)}/plugins/${encodeURIComponent(pluginId)}/${encodeURIComponent(screenId)}`,
          );
        },
        openSurface(pluginId, surfaceId, params) {
          deps.openRoute(
            buildPluginSurfaceRoute(
              plugin.serverId,
              pluginId,
              { kind: "surface", id: surfaceId },
              params,
            ),
          );
        },
        openWorkspacePanel() {
          throw new Error("No active workspace");
        },
        openAgentPanel() {
          throw new Error("No active workspace");
        },
      });

    const focusRouteHost = (route: string | void, fallbackServerId: string) => {
      if (!deps.focusHost) return;
      const destinationServerId =
        (typeof route === "string" ? parseServerIdFromPathname(route) : null) ?? fallbackServerId;
      if (!deps.isHostRegistered || deps.isHostRegistered(destinationServerId)) {
        deps.focusHost(destinationServerId);
      }
    };

    const event: PluginNotificationOpenEvent = Object.freeze({
      type: "opened" as const,
      notificationId: target.notificationId,
      data: target.data ? cloneAndFreeze(target.data) : undefined,
    });

    const context: PluginNotificationOpenContext = {
      ...capabilities,
      event,
      navigation: {
        openAgent: ({ agentId, serverId: targetServerId, focusHost }) => {
          const resolvedServerId = targetServerId ?? target.serverId;
          const route = deps.openAgent({ serverId: resolvedServerId, agentId });
          if (focusHost) {
            focusRouteHost(route, resolvedServerId);
          }
        },
        openWorkspace: ({ workspaceId, serverId: targetServerId, focusHost }) => {
          const resolvedServerId = targetServerId ?? target.serverId;
          const route = deps.openWorkspace({ serverId: resolvedServerId, workspaceId });
          if (focusHost) {
            focusRouteHost(route, resolvedServerId);
          }
        },
      },
    };

    let anySucceeded = false;
    for (const handler of plugin.notificationOpenHandlers) {
      try {
        await handler(context);
        anySucceeded = true;
      } catch (error) {
        if (deps.onError) {
          deps.onError(error, { serverId: target.serverId, pluginId: target.pluginId });
        } else {
          console.warn(
            `[Plugins] onNotificationOpen handler failed for ${target.serverId}/${target.pluginId}`,
            error,
          );
        }
      }
    }
    if (anySucceeded) {
      return;
    }
  }

  applyDeclarativeFallback(target, deps);
}
