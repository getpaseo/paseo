import { router, type Href } from "expo-router";
import type { PaseoInternalLinkTarget } from "@getpaseo/protocol/internal-link";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { navigateToAgent, type NavigateToAgentInput } from "@/utils/navigate-to-agent";
import { paseoDeepLinkToWorkspaceTabTarget } from "@/utils/paseo-deep-link";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";

export interface InternalLinkNavigatorDeps {
  openAgent: (input: NavigateToAgentInput) => void;
  openWorkspace: (input: {
    serverId: string;
    workspaceId: string;
    target?: WorkspaceTabTarget;
  }) => void;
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
  if (target.kind === "route") {
    deps.navigateRoute(target.route);
    return;
  }

  if (target.kind === "agent") {
    // A link names this agent explicitly, so its tab stays open even when the agent is archived.
    deps.openAgent({ serverId: target.serverId, agentId: target.agentId, pin: true });
    return;
  }

  if (target.kind === "workspace") {
    deps.openWorkspace({ serverId: target.serverId, workspaceId: target.workspaceId });
    return;
  }

  deps.openWorkspace({
    serverId: target.serverId,
    workspaceId: target.workspaceId,
    target: paseoDeepLinkToWorkspaceTabTarget(target),
  });
}
