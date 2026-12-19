import { usePathname } from "expo-router";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useAppSettings } from "@/hooks/use-settings";
import type { AppSettings } from "@/hooks/use-settings/storage";
import { useInstalledPlugins } from "@/plugins/registry";
import {
  getPluginContributionHosts,
  subscribePluginContributionHosts,
} from "@/plugins/contribution-host";
import { hostIdFromPathname } from "@/plugins/routes";
import { groupPluginSidebarItems, scopePluginSidebarFooterGroup } from "@/plugins/sidebar-groups";
import {
  arrangeSidebarItems,
  moveSidebarItem,
  reorderSidebarItems,
  setSidebarItemVisible,
  type SidebarArrangement,
  type SidebarItemSources,
  type SidebarLayout,
  type SidebarPlace,
  type SidebarPreferenceChange,
} from "./arrangement";
import {
  resolveSidebarNavItems,
  setSidebarNavItemVisible,
  type SectionPluginGroups,
  type SidebarNavItem,
  type SidebarSection,
} from "./model";

const PREFERENCE_FIELDS = {
  header: "sidebarNavItems",
  footer: "sidebarFooterItems",
} as const satisfies Record<SidebarSection, keyof AppSettings>;

type PluginGroups = SidebarItemSources["pluginGroups"];
type StoredLists = Pick<AppSettings, (typeof PREFERENCE_FIELDS)[SidebarSection]>;

function usePluginGroups(): {
  [Section in SidebarSection]: readonly SectionPluginGroups[Section][];
} {
  const plugins = useInstalledPlugins();
  const currentHostId = hostIdFromPathname(usePathname());
  const preferredHosts = useSyncExternalStore(
    subscribePluginContributionHosts,
    getPluginContributionHosts,
    getPluginContributionHosts,
  );
  const header = useMemo(() => groupPluginSidebarItems(plugins, "header"), [plugins]);
  const footer = useMemo(() => groupPluginSidebarItems(plugins, "footer"), [plugins]);
  return useMemo(
    () => ({
      header,
      footer: footer.map((group) =>
        scopePluginSidebarFooterGroup(group, currentHostId, preferredHosts),
      ),
    }),
    [currentHostId, footer, header, preferredHosts],
  );
}

function sourcesFrom(stored: StoredLists, pluginGroups: PluginGroups): SidebarItemSources {
  return {
    preferences: {
      header: stored[PREFERENCE_FIELDS.header],
      footer: stored[PREFERENCE_FIELDS.footer],
    },
    pluginGroups,
  };
}

function toSettings(change: SidebarPreferenceChange): Partial<AppSettings> {
  return {
    ...(change.header ? { [PREFERENCE_FIELDS.header]: change.header } : {}),
    ...(change.footer ? { [PREFERENCE_FIELDS.footer]: change.footer } : {}),
  };
}

/** The layout on screen, from the app's width class. */
export function useSidebarLayout(): SidebarLayout {
  return useIsCompactFormFactor() ? "compact" : "wide";
}

export interface UseSidebarArrangementReturn<L extends SidebarLayout> {
  arrangement: SidebarArrangement<L>;
  setVisible: (place: SidebarPlace, item: SidebarNavItem, visible: boolean) => void;
  move: (place: SidebarPlace, item: SidebarNavItem, direction: "up" | "down") => void;
  reorder: (place: SidebarPlace, orderedKeys: readonly string[]) => void;
}

/**
 * The layout's places with their items, and the user's commands on them. The sidebar draws from
 * it and Settings › Sidebar lists it, so the two show the same thing. Each command reads the
 * stored lists at the moment it applies, so quick presses each take one step.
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
        sourcesFrom({ sidebarNavItems, sidebarFooterItems }, pluginGroups),
      ),
    [layout, pluginGroups, sidebarNavItems, sidebarFooterItems],
  );

  const setVisible = useCallback(
    (place: SidebarPlace, item: SidebarNavItem, visible: boolean) => {
      void updateSettings((current) =>
        toSettings(
          setSidebarItemVisible({
            layout,
            sources: sourcesFrom(current, pluginGroups),
            placeId: place.id,
            key: item.key,
            visible,
          }),
        ),
      );
    },
    [layout, pluginGroups, updateSettings],
  );

  const move = useCallback(
    (place: SidebarPlace, item: SidebarNavItem, direction: "up" | "down") => {
      void updateSettings((current) =>
        toSettings(
          moveSidebarItem({
            layout,
            sources: sourcesFrom(current, pluginGroups),
            placeId: place.id,
            key: item.key,
            direction,
          }),
        ),
      );
    },
    [layout, pluginGroups, updateSettings],
  );

  const reorder = useCallback(
    (place: SidebarPlace, orderedKeys: readonly string[]) => {
      void updateSettings((current) =>
        toSettings(
          reorderSidebarItems({
            layout,
            sources: sourcesFrom(current, pluginGroups),
            placeId: place.id,
            orderedKeys: [...orderedKeys],
          }),
        ),
      );
    },
    [layout, pluginGroups, updateSettings],
  );

  return { arrangement, setVisible, move, reorder };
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
  const field = PREFERENCE_FIELDS[section];
  const preferences = settings[field];
  const items = useMemo(
    () => resolveSidebarNavItems({ section, pluginGroups: pluginGroups[section], preferences }),
    [pluginGroups, preferences, section],
  );
  const setVisible = useCallback(
    (key: string, visible: boolean) => {
      void updateSettings((current) => ({
        [field]: setSidebarNavItemVisible({
          items: resolveSidebarNavItems({
            section,
            pluginGroups: pluginGroups[section],
            preferences: current[field],
          }),
          key,
          visible,
          previous: current[field],
        }),
      }));
    },
    [field, pluginGroups, section, updateSettings],
  );
  return { items, setVisible };
}
