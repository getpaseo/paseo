import { router, type Href } from "expo-router";
import type { PaseoInternalLinkTarget } from "@getpaseo/protocol/internal-link";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { decodeWorkspaceIdFromPathSegment } from "@/utils/host-routes";
import { navigateToAgent } from "@/utils/navigate-to-agent";

export interface InternalLinkNavigatorDeps {
  openAgent: (input: { serverId: string; agentId: string }) => void;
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
    deps.openAgent({ serverId: target.serverId, agentId: target.agentId });
    return;
  }

  if (target.kind === "workspace") {
    const workspaceId = decodeWorkspaceIdFromPathSegment(target.workspaceId) ?? target.workspaceId;
    deps.openWorkspace({ serverId: target.serverId, workspaceId });
    return;
  }

  deps.navigateRoute(target.route);
}
