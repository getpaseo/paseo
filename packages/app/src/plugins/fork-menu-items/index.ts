import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { createPluginAgentActionContext } from "../actions";
import { createPluginClientStateSource } from "../client-state/source";
import { usePluginHostNavigation } from "../host-navigation";
import { createPluginNavigation } from "../navigation";
import { useInstalledPlugins } from "../registry";
import { buildPluginForkMenuItems, type PluginForkMenuItem } from "./model";

export {
  isPluginForkMenuItemKey,
  toPluginForkBoundary,
  type PluginForkMenuItem,
  type PluginForkMenuItemKey,
} from "./model";

const NO_ITEMS: readonly PluginForkMenuItem[] = [];

/** The plugin items the fork menus of one agent's chat offer. Stable until plugins change. */
export function usePluginForkMenuItems(input: {
  serverId: string;
  workspaceId: string | null | undefined;
  agentId: string;
}): readonly PluginForkMenuItem[] {
  const { serverId, workspaceId, agentId } = input;
  const installed = useInstalledPlugins();
  const hostNavigation = usePluginHostNavigation(serverId);
  const { t } = useTranslation();
  const unavailableMessage = t("message.actions.forkFailed");
  return useMemo(() => {
    if (!workspaceId) return NO_ITEMS;
    const state = createPluginClientStateSource(serverId);
    const navigation = createPluginNavigation({ serverId, workspaceId });
    const items = buildPluginForkMenuItems({
      plugins: installed,
      serverId,
      navigation: hostNavigation,
      unavailableMessage,
      resolveContext: (plugin) =>
        createPluginAgentActionContext({ plugin, navigation, state, workspaceId, agentId }),
    });
    return items.length > 0 ? items : NO_ITEMS;
  }, [agentId, hostNavigation, installed, serverId, unavailableMessage, workspaceId]);
}
