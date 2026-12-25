import {
  getPluginContributionHosts,
  legacySidebarItemHostKey,
  pluginScreensHostKey,
} from "./contribution-host";
import type {
  InstalledPlugin,
  PluginSidebarContribution,
  PluginSidebarItemContribution,
  PluginSidebarSection,
} from "./types";
import type { PluginIcon } from "@getpaseo/plugin/client";

export interface PluginSidebarTarget {
  plugin: InstalledPlugin;
  item: PluginSidebarItemContribution;
}

// COMPAT(pluginSidebarAliases): added in v0.11.0, remove after 2027-03-29
export interface PluginLegacySidebarTarget {
  plugin: InstalledPlugin;
  item: PluginSidebarContribution;
}

interface PluginSidebarGroupBase {
  key: string;
  pluginId: string;
  contributionId: string;
  title: string;
}

export type PluginSidebarItemGroup = PluginSidebarGroupBase & {
  kind: "item";
  targets: PluginSidebarTarget[];
};

/**
 * One sidebar item, coalesced across every host that contributes it. A `legacy` group is an
 * `addSidebarItem` row: the app draws it with its registered icon and it opens its sidebar route.
 */
export type PluginSidebarGroup =
  | PluginSidebarItemGroup
  | (PluginSidebarGroupBase & {
      kind: "legacy";
      icon: PluginIcon;
      targets: PluginLegacySidebarTarget[];
    });

/**
 * A footer plugin sidebar item scoped to the single host selected for this arrangement. Carrying
 * the selected target and presentation on its own type guarantees layout, overflow, and rendering
 * read the exact same installation.
 */
export type PluginFooterSidebarGroup = PluginSidebarGroupBase & {
  kind: "footer";
  target: PluginSidebarTarget;
  presentation: "row" | "icon";
};

function groupKey(pluginId: string, section: PluginSidebarSection, itemId: string) {
  return section === "header"
    ? legacySidebarItemHostKey(pluginId, itemId)
    : `${pluginId}/sidebar-${section}/${itemId}`;
}

export function groupPluginSidebarItems(
  plugins: InstalledPlugin[],
  section: "footer",
): PluginSidebarItemGroup[];
export function groupPluginSidebarItems(
  plugins: InstalledPlugin[],
  section: PluginSidebarSection,
): PluginSidebarGroup[];
export function groupPluginSidebarItems(
  plugins: InstalledPlugin[],
  section: PluginSidebarSection,
): PluginSidebarGroup[] {
  const groups = new Map<string, PluginSidebarGroup>();
  for (const plugin of plugins) {
    const legacyItems = section === "header" ? plugin.legacySidebarItems : [];
    for (const item of legacyItems) {
      const key = groupKey(plugin.id, section, item.id);
      const existing = groups.get(key);
      if (existing?.kind === "legacy") existing.targets.push({ plugin, item });
      else if (!existing) {
        groups.set(key, {
          kind: "legacy",
          key,
          pluginId: plugin.id,
          contributionId: item.id,
          title: plugin.i18n.resolve(item.title, plugin.locale),
          icon: item.icon,
          targets: [{ plugin, item }],
        });
      }
    }
    for (const item of plugin.sidebarItems[section]) {
      const key = groupKey(plugin.id, section, item.id);
      const existing = groups.get(key);
      if (existing?.kind === "item") existing.targets.push({ plugin, item });
      else if (!existing) {
        groups.set(key, {
          kind: "item",
          key,
          pluginId: plugin.id,
          contributionId: item.id,
          title: plugin.i18n.resolve(item.title, plugin.locale),
          targets: [{ plugin, item }],
        });
      }
    }
  }
  return [...groups.values()];
}

/**
 * The host a group's row uses: the current route's host, else the remembered one, else the first.
 * A legacy row remembers its own host; other items share the host last used with the plugin's
 * screens.
 *
 * `preferRemembered` (the sidebar's header rows) puts the remembered choice first. A plugin
 * screen that aggregates several hosts, and opens agents on them, would otherwise have its row
 * follow the route onto whichever host was last opened, and show only that host's items. The
 * footer keeps the route first: its icon must match the context it sits in.
 */
export function selectPluginSidebarTarget<Group extends PluginSidebarGroup>(
  group: Group,
  currentHostId: string | null,
  preferredHosts = getPluginContributionHosts(),
  preferRemembered = false,
): Group["targets"][number] {
  const rememberedHostId = preferredHosts.get(
    group.kind === "legacy" ? group.key : pluginScreensHostKey(group.pluginId),
  );
  const targets: Group["targets"] = group.targets;
  const byRoute = () => targets.find((target) => target.plugin.serverId === currentHostId);
  const byRemembered = () => targets.find((target) => target.plugin.serverId === rememberedHostId);
  const [first, second] = preferRemembered ? [byRemembered, byRoute] : [byRoute, byRemembered];
  return first() ?? second() ?? targets[0];
}

/** Footer placement and rendering must use the same installation for this arrangement. */
export function scopePluginSidebarFooterGroup(
  group: PluginSidebarItemGroup,
  currentHostId: string | null,
  preferredHosts = getPluginContributionHosts(),
): PluginFooterSidebarGroup {
  const target = selectPluginSidebarTarget(group, currentHostId, preferredHosts);
  return {
    kind: "footer",
    key: group.key,
    pluginId: group.pluginId,
    contributionId: group.contributionId,
    title: target.plugin.i18n.resolve(target.item.title, target.plugin.locale),
    target,
    presentation: target.item.presentation === "icon" ? "icon" : "row",
  };
}

export function isPluginSidebarFooterIcon(group: PluginFooterSidebarGroup): boolean {
  return group.presentation === "icon";
}
