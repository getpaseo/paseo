import { useEffect, useMemo } from "react";
import { useCommandCenterActionRunner, useCommandCenterActions } from "@/command-center/provider";
import { displayKeysFor, getDisplayPlatform, useKeybindings } from "@/keyboard";
import { useToast } from "@/contexts/toast-context";
import { useRouteHostId } from "@/navigation/route-location";
import { useDeferredActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceExists } from "@/stores/session-store-hooks";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { normalizeWorkspaceOpaqueId } from "@/utils/workspace-identity";
import { createPluginClientStateSource } from "../client-state/source";
import {
  acquirePluginLocationPublisher,
  publishPluginLocation,
  releasePluginLocationPublisher,
} from "../location";
import { pluginDisplayName, usePluginList } from "../plugin-list";
import { useInstalledPlugins } from "../registry";
import { buildPluginCommandCenterContributions } from "./contributions";
import { getFocusedTabInfo } from "./context";
import { createPluginNavigation } from "../navigation";

export function PluginCommandCenterActions() {
  const routeHostId = useRouteHostId();
  const selection = useDeferredActiveWorkspaceSelection();
  const serverId = selection?.serverId ?? routeHostId;
  const workspaceId = selection?.workspaceId ?? null;
  const workspaceExists = useWorkspaceExists(serverId, workspaceId);
  const workspaceKey = serverId && workspaceId ? `${serverId}:${workspaceId}` : null;
  const layout = useWorkspaceLayoutStore((state) =>
    workspaceKey ? (state.layoutByWorkspace[workspaceKey] ?? null) : null,
  );
  const focusedTab = getFocusedTabInfo(layout);
  const focusedAgentId = focusedTab.agentId;
  const agentExists = useSessionStore((state) => {
    if (!serverId || !focusedAgentId) return null;
    const session = state.sessions[serverId];
    const agent =
      session?.agents.get(focusedAgentId) ?? session?.agentDetails.get(focusedAgentId) ?? null;
    return (
      Boolean(agent) &&
      Boolean(workspaceId) &&
      normalizeWorkspaceOpaqueId(agent?.workspaceId) === normalizeWorkspaceOpaqueId(workspaceId)
    );
  });
  const handedAgentId = agentExists ? focusedAgentId : null;
  const handedWorkspaceId = workspaceExists ? workspaceId : null;
  // Plugin actions and a plugin's `{ focused: true }` composer read this location.
  // Known limit: this publishes in an effect, so a command that runs on the first commit after a
  // route change can still see the previous route's location. Publishing from a shared
  // navigation/focus context would remove the gap.
  useEffect(() => {
    publishPluginLocation(
      serverId
        ? {
            serverId,
            workspaceId: handedWorkspaceId,
            agentId: handedAgentId,
            tabKind: focusedTab.tabKind,
            tabTargetId: focusedTab.tabTargetId,
            panelId: focusedTab.panelId,
          }
        : null,
    );
  }, [
    focusedTab.panelId,
    focusedTab.tabKind,
    focusedTab.tabTargetId,
    handedAgentId,
    handedWorkspaceId,
    serverId,
  ]);
  useEffect(() => {
    acquirePluginLocationPublisher();
    return () => releasePluginLocationPublisher();
  }, []);
  const installed = useInstalledPlugins();
  const plugins = useMemo(
    () => installed.filter((plugin) => plugin.serverId === serverId),
    [installed, serverId],
  );
  const stateSource = useMemo(
    () => (serverId ? createPluginClientStateSource(serverId) : null),
    [serverId],
  );
  const configured = usePluginList(serverId ?? "", {
    enabled: serverId !== null,
  });
  const pluginNames = useMemo(
    () => new Map((configured.data ?? []).map((item) => [item.id, pluginDisplayName(item)])),
    [configured.data],
  );
  const toast = useToast();
  const actionRunner = useCommandCenterActionRunner();
  const bindings = useKeybindings();
  const actions = useMemo(() => {
    if (!serverId || !stateSource) return [];
    return buildPluginCommandCenterContributions({
      plugins,
      state: stateSource,
      workspaceId: workspaceExists ? workspaceId : null,
      agentId: handedAgentId,
      navigation: createPluginNavigation({ serverId, workspaceId }),
      reportError(error) {
        toast.error(error instanceof Error ? error.message : String(error));
      },
      pluginName: (pluginId) => pluginNames.get(pluginId) ?? pluginId,
      shortcutKeys: (actionId) => displayKeysFor(bindings, actionId, getDisplayPlatform()),
      canDispatch: actionRunner.canDispatch,
      dispatch: actionRunner.dispatch,
    });
  }, [
    actionRunner,
    bindings,
    handedAgentId,
    pluginNames,
    plugins,
    serverId,
    stateSource,
    toast,
    workspaceExists,
    workspaceId,
  ]);

  useCommandCenterActions({
    sourceId: serverId ? `plugins:${serverId}` : "plugins",
    enabled: plugins.length > 0,
    actions,
  });
  return null;
}
