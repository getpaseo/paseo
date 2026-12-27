import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useSessionStore } from "@/stores/session-store";
import { resolveWorkspaceMapKeyByIdentity } from "@/utils/workspace-identity";
import { useMemo } from "react";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { getHostRuntimeStore } from "@/runtime/host-runtime";

import { getIsElectron } from "@/constants/platform";
import { createWorkspaceBrowser } from "@/desktop/browser/store";
import { createPluginHostNavigation } from "./host-navigation-model";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";

export function usePluginHostNavigation(
  serverId: string,
  options?: { onNavigate?: () => void },
): NonNullable<PluginSurfaceProps["navigation"]> {
  // A new callback must not give the plugin a new `navigation`.
  const onNavigate = useStableEvent(() => options?.onNavigate?.());
  return useMemo(
    () =>
      createPluginHostNavigation(serverId, {
        browserAvailable: getIsElectron(),
        isHostRegistered: (targetServerId) =>
          getHostRuntimeStore()
            .getHosts()
            .some((host) => host.serverId === targetServerId),
        openAgent: navigateToAgent,
        openWorkspace: navigateToWorkspace,
        createBrowser: createWorkspaceBrowser,
        focusHost: (targetServerId) => useSidebarViewStore.getState().focusHost(targetServerId),
        resolveWorkspace: ({ serverId: targetServerId, workspaceId }) =>
          resolveWorkspaceMapKeyByIdentity({
            workspaces: useSessionStore.getState().sessions[targetServerId]?.workspaces,
            workspaceId,
          }),
        onNavigate,
        resolveAgentWorkspace: ({ serverId: targetServerId, agentId }) => {
          const session = useSessionStore.getState().sessions[targetServerId];
          const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
          return agent?.workspaceId ?? null;
        },
      }),
    [onNavigate, serverId],
  );
}
