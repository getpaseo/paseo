import { useCallback, useMemo } from "react";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useAppSettings } from "@/hooks/use-settings";
import type { AppSettings } from "@/hooks/use-settings/storage";
import { useInstalledPlugins } from "@/plugins/registry";
import { groupPluginSidebarItems, type PluginSidebarGroup } from "@/plugins/sidebar-groups";
import {
  arrangeSidebarItems,
  findSidebarPlaceEntry,
  type SidebarArrangement,
  type SidebarLayout,
  type SidebarPlace,
  type SidebarPlaceEntry,
  type SidebarSections,
} from "./arrangement";
import {
  moveSidebarNavItem,
  resolveSidebarNavItems,
  setSidebarNavItemVisible,
  type SidebarNavItem,
  type SidebarSection,
} from "./model";

const PREFERENCE_FIELDS = {
  header: "sidebarNavItems",
  footer: "sidebarFooterItems",
} as const satisfies Record<SidebarSection, keyof AppSettings>;

type PluginGroups = Record<SidebarSection, readonly PluginSidebarGroup[]>;

function usePluginGroups(): PluginGroups {
  const plugins = useInstalledPlugins();
  return useMemo(
    () => ({
      header: groupPluginSidebarItems(plugins, "header"),
      footer: groupPluginSidebarItems(plugins, "footer"),
    }),
    [plugins],
  );
}

type StoredSections = Pick<AppSettings, (typeof PREFERENCE_FIELDS)[SidebarSection]>;

function resolveSection<Section extends SidebarSection>(
  section: Section,
  pluginGroups: PluginGroups,
  stored: StoredSections,
): SidebarNavItem<Section>[] {
  return resolveSidebarNavItems({
    section,
    pluginGroups: pluginGroups[section],
    preferences: stored[PREFERENCE_FIELDS[section]],
  });
}

function resolveSections(pluginGroups: PluginGroups, stored: StoredSections): SidebarSections {
  return {
    header: resolveSection("header", pluginGroups, stored),
    footer: resolveSection("footer", pluginGroups, stored),
  };
}

export interface UseSidebarNavItemsReturn<Section extends SidebarSection> {
  /** Every item in the section in display order, hidden ones included. */
  items: SidebarNavItem<Section>[];
  setVisible: (key: string, visible: boolean) => void;
}

/** One stored section's items, whatever the layout. */
export function useSidebarNavItems<Section extends SidebarSection>(
  section: Section,
): UseSidebarNavItemsReturn<Section> {
  const pluginGroups = usePluginGroups();
  const { settings, updateSettings } = useAppSettings();
  const preferences = settings[PREFERENCE_FIELDS[section]];
  const items = useMemo(
    () => resolveSidebarNavItems({ section, pluginGroups: pluginGroups[section], preferences }),
    [pluginGroups, preferences, section],
  );
  const setVisible = useCallback(
    (key: string, visible: boolean) => {
      void updateSettings((current) => setVisibleIn(section, pluginGroups, current, key, visible));
    },
    [pluginGroups, section, updateSettings],
  );
  return { items, setVisible };
}

function setVisibleIn(
  section: SidebarSection,
  pluginGroups: PluginGroups,
  current: AppSettings,
  key: string,
  visible: boolean,
): Partial<AppSettings> {
  const field = PREFERENCE_FIELDS[section];
  const previous = current[field];
  const items = resolveSection(section, pluginGroups, current);
  return { [field]: setSidebarNavItemVisible({ items, key, visible, previous }) };
}

/** The layout on screen, from the app's width class. */
export function useSidebarLayout(): SidebarLayout {
  return useIsCompactFormFactor() ? "compact" : "wide";
}

export interface UseSidebarArrangementReturn<L extends SidebarLayout> {
  arrangement: SidebarArrangement<L>;
  setVisible: (entry: SidebarPlaceEntry, visible: boolean) => void;
  move: (place: SidebarPlace, entry: SidebarPlaceEntry, direction: "up" | "down") => void;
}

/**
 * The layout's places with their items, and the user's commands on them. The sidebar draws from
 * it and Settings › Sidebar lists it, so the two show the same thing.
 */
export function useSidebarArrangement<L extends SidebarLayout>(
  layout: L,
): UseSidebarArrangementReturn<L> {
  const pluginGroups = usePluginGroups();
  const { settings, updateSettings } = useAppSettings();
  const { sidebarNavItems, sidebarFooterItems } = settings;
  const arrangement = useMemo(
    () =>
      arrangeSidebarItems(
        layout,
        resolveSections(pluginGroups, { sidebarNavItems, sidebarFooterItems }),
      ),
    [layout, pluginGroups, sidebarNavItems, sidebarFooterItems],
  );

  const setVisible = useCallback(
    (entry: SidebarPlaceEntry, visible: boolean) => {
      void updateSettings((current) =>
        setVisibleIn(entry.section, pluginGroups, current, entry.item.key, visible),
      );
    },
    [pluginGroups, updateSettings],
  );

  const move = useCallback(
    (place: SidebarPlace, entry: SidebarPlaceEntry, direction: "up" | "down") => {
      void updateSettings((current) => {
        // Reads the place again from the stored order, so quick presses each move one step.
        const currentEntry = findSidebarPlaceEntry(
          arrangeSidebarItems(layout, resolveSections(pluginGroups, current)),
          place.id,
          entry.item.key,
        );
        if (!currentEntry?.move) return {};
        const field = PREFERENCE_FIELDS[currentEntry.section];
        return {
          [field]: moveSidebarNavItem({
            items: resolveSection(currentEntry.section, pluginGroups, current),
            among: currentEntry.move.among,
            key: currentEntry.item.key,
            direction,
            previous: current[field],
          }),
        };
      });
    },
    [layout, pluginGroups, updateSettings],
  );

  return { arrangement, setVisible, move };
}
