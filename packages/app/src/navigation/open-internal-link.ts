import { router, type Href } from "expo-router";
import type { PaseoInternalLinkTarget } from "@getpaseo/protocol/internal-link";
import { findInstalledPlugin } from "@/plugins/installation-lookup";
import { openPluginSurface } from "@/plugins/navigation";
import { pluginRegistry } from "@/plugins/registry";
import { resolvePluginSurfaceContribution } from "@/plugins/surface-contribution";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { decodeWorkspaceIdFromPathSegment } from "@/utils/host-routes";
import { navigateToAgent, type NavigateToAgentInput } from "@/utils/navigate-to-agent";

export interface InternalLinkNavigatorDeps {
  openAgent: (input: NavigateToAgentInput) => void;
  openWorkspace: (input: { serverId: string; workspaceId: string }) => void;
  navigateRoute: (route: string) => void;
}

const DEFAULT_DEPS: InternalLinkNavigatorDeps = {
  openAgent: (input) => {
    navigateToAgent(input);
  },
  openWorkspace: (input) => {
    navigateToWorkspace(input);
  },
  navigateRoute: (route) => {
    router.navigate(route as Href);
  },
};

/**
 * Navigates to a validated `paseo://` internal link target through Paseo's
 * route owners (`navigateToAgent`, `navigateToWorkspace`, `router.navigate`),
 * preserving Expo Router stack invariants across Desktop, Web, and Mobile.
 */
export function openInternalLink(
  target: PaseoInternalLinkTarget,
  deps: InternalLinkNavigatorDeps = DEFAULT_DEPS,
): void {
  if (target.kind === "agent") {
    // A link names this agent explicitly, so its tab stays open even when the agent is archived.
    deps.openAgent({ serverId: target.serverId, agentId: target.agentId, pin: true });
    return;
  }

  if (target.kind === "workspace") {
    const workspaceId = decodeWorkspaceIdFromPathSegment(target.workspaceId) ?? target.workspaceId;
    deps.openWorkspace({ serverId: target.serverId, workspaceId });
    return;
  }

  if (target.kind === "plugin-surface") {
    const { serverId, pluginId, surfaceKind, surfaceId, params } = target;
    const plugin = findInstalledPlugin(pluginRegistry, serverId, pluginId);
    if (!plugin) return;

    const identity = { kind: surfaceKind, id: surfaceId };
    const { surface, sidebarItem } = resolvePluginSurfaceContribution(plugin, identity);
    // Saved sidebar routes can fall back to a same-named screen. External links must match exactly.
    if (!surface || (surfaceKind === "sidebar" && !sidebarItem)) return;
    openPluginSurface({ serverId, pluginId, identity, params, navigate: deps.navigateRoute });
    return;
  }

  deps.navigateRoute(target.route);
}
