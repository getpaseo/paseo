import type { ActionDeclined } from "@/actions";
import {
  createPluginAgentActionContext,
  createPluginCapabilities,
  createPluginWorkspaceActionContext,
} from "../actions";
import { createPluginClientStateSource } from "../client-state/source";
import { getPluginLocation } from "../location";
import { createPluginNavigation } from "../navigation";
import type { InstalledPlugin, PluginActionEntry } from "../types";

const DECLINED: ActionDeclined = { handled: false };

/**
 * Runs a plugin action's `run` on the plugin's host. A workspace or agent
 * action needs the user to be in that workspace or agent on this host, and
 * declines otherwise.
 */
export function runPluginAction(
  plugin: InstalledPlugin,
  action: PluginActionEntry,
): void | ActionDeclined | Promise<void> {
  const location = getPluginLocation();
  const here = location?.serverId === plugin.serverId ? location : null;
  const workspaceId = here?.workspaceId ?? null;
  const navigation = createPluginNavigation({ serverId: plugin.serverId, workspaceId });
  if (action.context === "global") {
    return action.run?.({ context: "global", ...createPluginCapabilities(plugin, navigation) });
  }
  if (workspaceId === null) return DECLINED;
  const state = createPluginClientStateSource(plugin.serverId);
  if (action.context === "workspace") {
    const context = createPluginWorkspaceActionContext({ plugin, navigation, state, workspaceId });
    return context ? action.run?.(context) : DECLINED;
  }
  const agentId = here?.agentId ?? null;
  if (agentId === null) return DECLINED;
  const context = createPluginAgentActionContext({
    plugin,
    navigation,
    state,
    workspaceId,
    agentId,
  });
  return context ? action.run?.(context) : DECLINED;
}
