import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginWorkspaceRowMenuItemProps } from "@getpaseo/plugin/client";
import { useMemo } from "react";
import { withUnistyles } from "react-native-unistyles";
import { pluginThemeMapping, renderNothing, usePluginItemHost } from "../item-host";
import { PluginEnvironmentProvider } from "../popover";
import { useInstalledPlugins } from "../registry";
import { SurfaceErrorBoundary } from "../surface-error-boundary";
import type { InstalledPlugin, PluginWorkspaceRowMenuItemContribution } from "../types";
import { WorkspaceRowMenuItemSlotContext } from "./kit";

/**
 * Plugin items in a workspace row's menu. Only an open menu mounts them, so the sidebar's rows
 * never subscribe to the plugin registry on their behalf. No wrapper views: the menu spaces its
 * direct children, and an item that renders nothing must leave no gap.
 *
 * Render these last. An item can appear late, once its data loads, and above Archive it would move
 * Archive under the pointer. They get no separator, because nothing here knows whether any will draw.
 */
export function PluginWorkspaceRowMenuItems({
  serverId,
  workspaceId,
}: {
  serverId: string;
  workspaceId: string;
}) {
  const installed = useInstalledPlugins();
  return installed
    .filter((plugin) => plugin.serverId === serverId)
    .flatMap((plugin) =>
      plugin.workspaceRowMenuItems.map((item) => (
        <ThemedRowMenuItemHost
          key={`${plugin.id}/${item.id}`}
          plugin={plugin}
          item={item}
          workspaceId={workspaceId}
          uniProps={pluginThemeMapping}
        />
      )),
    );
}

function RowMenuItemHost({
  plugin,
  item,
  workspaceId,
  theme,
}: {
  plugin: InstalledPlugin;
  item: PluginWorkspaceRowMenuItemContribution;
  workspaceId: string;
  theme: PluginTheme;
}) {
  const { environment, props: hostProps } = usePluginItemHost(plugin, theme);
  const props = useMemo<PluginWorkspaceRowMenuItemProps>(
    () => ({ ...hostProps, workspaceId }),
    [hostProps, workspaceId],
  );
  const title = plugin.i18n.resolve(item.title, plugin.locale);
  const slot = useMemo(
    () => ({ title, testID: `workspace-row-menu-plugin-item-${plugin.id}-${item.id}` }),
    [title, plugin.id, item.id],
  );
  const Item = item.Component;
  return (
    <SurfaceErrorBoundary installation={plugin} Surface={Item} renderError={renderNothing}>
      <PluginEnvironmentProvider environment={environment}>
        <WorkspaceRowMenuItemSlotContext.Provider value={slot}>
          <Item {...props} />
        </WorkspaceRowMenuItemSlotContext.Provider>
      </PluginEnvironmentProvider>
    </SurfaceErrorBoundary>
  );
}

const ThemedRowMenuItemHost = withUnistyles(RowMenuItemHost);
