import type { SubagentsPillChoice } from "@/hooks/use-settings/storage";
import type { InstalledPlugin, PluginComposerPillItemContribution } from "../types";

export interface ComposerPillItemTarget {
  plugin: InstalledPlugin;
  item: PluginComposerPillItemContribution;
}

export interface SubagentsPillOffer extends ComposerPillItemTarget {
  /** `<pluginId>/<itemId>`, the value the setting stores. */
  id: `${string}/${string}`;
  title: string;
}

/** The value `subagentsPill` stores for an item. */
export function composerPillItemChoice(target: ComposerPillItemTarget): `${string}/${string}` {
  return `${target.plugin.id}/${target.item.id}`;
}

/**
 * Every composer pill item that offers to replace Paseo's subagents pill, across hosts, one entry
 * per `<pluginId>/<itemId>` (the same plugin on two hosts is one choice), in install order.
 */
export function subagentsPillOffers(plugins: readonly InstalledPlugin[]): SubagentsPillOffer[] {
  const offers = new Map<string, SubagentsPillOffer>();
  for (const plugin of plugins) {
    for (const item of plugin.composerPillItems) {
      if (item.replaces !== "subagents") continue;
      const id = composerPillItemChoice({ plugin, item });
      if (offers.has(id)) continue;
      offers.set(id, {
        id,
        plugin,
        item,
        title: plugin.i18n.resolve(item.title, plugin.locale),
      });
    }
  }
  return [...offers.values()];
}

/**
 * The plugin item that takes the subagents slot for an agent on `serverId`, or null for Paseo's
 * own pill. Null whenever the pick can't be honoured (Paseo picked, the plugin isn't installed or
 * enabled on this host, or the item no longer offers to replace it), so the slot fails open.
 */
export function resolveSubagentsPill(
  plugins: readonly InstalledPlugin[],
  serverId: string,
  choice: SubagentsPillChoice,
): ComposerPillItemTarget | null {
  if (choice === "paseo") return null;
  for (const plugin of plugins) {
    if (plugin.serverId !== serverId) continue;
    for (const item of plugin.composerPillItems) {
      if (item.replaces !== "subagents") continue;
      if (composerPillItemChoice({ plugin, item }) === choice) return { plugin, item };
    }
  }
  return null;
}

/** Items the ordinary pill row mounts: offers to replace a built-in pill mount only in its slot. */
export function isPlainComposerPillItem(item: PluginComposerPillItemContribution): boolean {
  return item.replaces === undefined;
}

/** Whether the pill row mounts any item on `serverId`: a plain one, or the pick for the subagents slot. */
export function mountsComposerPillItem(
  plugins: readonly InstalledPlugin[],
  serverId: string,
  choice: SubagentsPillChoice,
): boolean {
  return (
    plugins.some(
      (plugin) =>
        plugin.serverId === serverId && plugin.composerPillItems.some(isPlainComposerPillItem),
    ) || resolveSubagentsPill(plugins, serverId, choice) !== null
  );
}
