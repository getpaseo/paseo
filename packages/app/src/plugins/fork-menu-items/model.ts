import type {
  PluginAgentCommandContext,
  PluginForkBoundary,
  PluginForkMenuContext,
  PluginHostNavigationActions,
  PluginIcon,
  PluginText,
} from "@getpaseo/plugin/client";
import type { InstalledPlugin } from "../types";

/** A fork menu selection that belongs to a plugin item, unlike Paseo's `"tab"` and `"workspace"`. */
export type PluginForkMenuItemKey = `plugin:${string}`;

export interface PluginForkMenuItem {
  key: PluginForkMenuItemKey;
  title: string;
  icon?: PluginIcon;
  run(boundary: PluginForkBoundary): Promise<void>;
}

/** The boundary Paseo resolves for its own fork targets (`resolveAssistantTurnForkBoundary`). */
export interface ResolvedForkBoundary {
  boundaryCursor?: { epoch: string; seq: number };
  boundaryMessageId?: string;
}

export function pluginForkMenuItemKey(pluginId: string, itemId: string): PluginForkMenuItemKey {
  return `plugin:${pluginId}/${itemId}`;
}

export function isPluginForkMenuItemKey(value: string): value is PluginForkMenuItemKey {
  return value.startsWith("plugin:");
}

/**
 * The plugin's view of a fork point, frozen like every snapshot a plugin receives. The fork menu
 * only appears on completed replies, so there is always one.
 */
export function toPluginForkBoundary(boundary: ResolvedForkBoundary): PluginForkBoundary {
  const cursor = boundary.boundaryCursor;
  return Object.freeze({
    ...(cursor ? { cursor: Object.freeze({ epoch: cursor.epoch, seq: cursor.seq }) } : {}),
    ...(boundary.boundaryMessageId ? { messageId: boundary.boundaryMessageId } : {}),
  });
}

type ForkMenuPlugin = Pick<InstalledPlugin, "id" | "serverId" | "forkMenuItems" | "locale"> & {
  i18n: { resolve(text: PluginText, locale: string): string };
};

/**
 * The plugin items of one agent's fork menu, in installation then registration order. The agent
 * context is built when an item runs, so an item never acts on a snapshot taken before the click.
 */
export function buildPluginForkMenuItems<Plugin extends ForkMenuPlugin>(input: {
  plugins: readonly Plugin[];
  serverId: string;
  resolveContext(plugin: Plugin): PluginAgentCommandContext | null;
  navigation: PluginHostNavigationActions;
  unavailableMessage: string;
}): PluginForkMenuItem[] {
  return input.plugins
    .filter((plugin) => plugin.serverId === input.serverId)
    .flatMap((plugin) =>
      plugin.forkMenuItems.map((item) => ({
        key: pluginForkMenuItemKey(plugin.id, item.id),
        title: plugin.i18n.resolve(item.title, plugin.locale),
        ...(item.icon !== undefined ? { icon: item.icon } : {}),
        async run(boundary: PluginForkBoundary) {
          const context = input.resolveContext(plugin);
          if (!context) throw new Error(input.unavailableMessage);
          const forkContext: PluginForkMenuContext = {
            ...context,
            boundary,
            navigation: input.navigation,
          };
          await item.onSelect(forkContext);
        },
      })),
    );
}
