import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginWorkspaceRowMenuItemProps } from "@getpaseo/plugin/client";
import { useCallback, useMemo, useRef } from "react";
import { withUnistyles } from "react-native-unistyles";
import { useAppSettings } from "@/hooks/use-settings";
import { pluginThemeMapping, renderNothing, usePluginItemHost } from "../item-host";
import { PluginEnvironmentProvider } from "../popover";
import { useInstalledPlugins } from "../registry";
import { SurfaceErrorBoundary } from "../surface-error-boundary";
import type { InstalledPlugin, PluginWorkspaceRowMenuItemContribution } from "../types";
import { WorkspaceRowMenuItemSlotContext, type WorkspaceRowMenuItemSlot } from "./kit";
import { resolveWorkspaceRowButtons, workspaceRowButtonKey } from "./model";
import { runRowButtonAction, useRowButtonPending } from "./pending";

export {
  MAX_WORKSPACE_ROW_BUTTONS,
  resolveWorkspaceRowButtons,
  toggleWorkspaceRowButton,
  type PluginWorkspaceRowButton,
} from "./model";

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

/**
 * The same items as buttons, for those that offer one and that the user shows. Mount this only on a
 * row that is revealing its actions: it subscribes to the registry and mounts plugin components.
 */
export function PluginWorkspaceRowButtons({
  serverId,
  workspaceId,
  onDrawn,
}: {
  serverId: string;
  workspaceId: string;
  /** Called before paint for each button that draws. Returns what to call when it goes. */
  onDrawn: () => () => void;
}) {
  const installed = useInstalledPlugins();
  const {
    settings: { sidebarPluginRowButtons },
  } = useAppSettings();
  const shown = useMemo(
    () =>
      new Set(
        resolveWorkspaceRowButtons(installed, sidebarPluginRowButtons)
          .filter((button) => button.shown)
          .map((button) => button.key),
      ),
    [installed, sidebarPluginRowButtons],
  );
  return installed
    .filter((plugin) => plugin.serverId === serverId)
    .flatMap((plugin) =>
      plugin.workspaceRowMenuItems
        .filter((item) => shown.has(workspaceRowButtonKey(plugin.id, item.id)))
        .map((item) => (
          <ThemedRowMenuItemHost
            key={`${plugin.id}/${item.id}`}
            plugin={plugin}
            item={item}
            workspaceId={workspaceId}
            onButtonDrawn={onDrawn}
            uniProps={pluginThemeMapping}
          />
        )),
    );
}

function RowMenuItemHost({
  plugin,
  item,
  workspaceId,
  onButtonDrawn,
  theme,
}: {
  plugin: InstalledPlugin;
  item: PluginWorkspaceRowMenuItemContribution;
  workspaceId: string;
  /** Draws the item as a row button instead of a menu row. */
  onButtonDrawn?: () => () => void;
  theme: PluginTheme;
}) {
  const { environment, props: hostProps } = usePluginItemHost(plugin, theme);
  const presentation = onButtonDrawn ? "button" : "menu";
  const props = useMemo<PluginWorkspaceRowMenuItemProps>(
    () => ({ ...hostProps, workspaceId, presentation }),
    [hostProps, workspaceId, presentation],
  );
  const title = plugin.i18n.resolve(item.title, plugin.locale);
  const drawnRef = useRef(false);
  const claimButton = useCallback(() => {
    if (drawnRef.current) {
      throw new Error(
        'A workspace row menu item may render at most one WorkspaceRowMenuItem when its presentation is "button"',
      );
    }
    drawnRef.current = true;
    const release = onButtonDrawn?.();
    return () => {
      drawnRef.current = false;
      release?.();
    };
  }, [onButtonDrawn]);
  const pending = useRowButtonPending(item, workspaceId);
  const runButton = useCallback(
    (action: () => Promise<void>) => runRowButtonAction(item, workspaceId, action),
    [item, workspaceId],
  );
  const slot = useMemo<WorkspaceRowMenuItemSlot>(
    () => ({
      presentation,
      title,
      testID: `workspace-row-${presentation}-plugin-item-${plugin.id}-${item.id}`,
      claimButton,
      pending,
      runButton,
    }),
    [presentation, title, plugin.id, item.id, claimButton, pending, runButton],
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
