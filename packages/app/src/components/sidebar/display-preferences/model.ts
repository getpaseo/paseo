import {
  resolveSidebarProjectFilterHosts,
  type SidebarProjectFilterTarget,
} from "@/projects/sidebar-project-filter";
import { useLocalProjectLinksStore } from "@/projects/local-project-links-store";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import {
  selectHydratedWorkspaceServerIds,
  selectWorkspaceStructure,
} from "@/stores/session-store-hooks/selectors";
import type { SidebarSort } from "../sidebar-sort";
import { useCallback, useMemo } from "react";
import {
  useAppSettings,
  type SidebarWorkspaceTrailing,
  type WorkspaceTitleSource,
} from "@/hooks/use-settings";
import {
  useSidebarViewStore,
  type SidebarGroupMode,
  type SidebarLabelFilter,
} from "@/stores/sidebar-view-store";
import { useInstalledPlugins } from "@/plugins/registry";
import {
  groupPluginWorkspaceRowBadgeItems,
  isWorkspaceRowBadgeItemVisible,
  type PluginWorkspaceRowBadgeItemGroup,
} from "@/plugins/workspace-row-badge-items";
import { DEFAULT_SIDEBAR_CHECKS_DISPLAY, type SidebarChecksDisplay } from "./checks-display";
import { DEFAULT_SIDEBAR_ROW_ITEMS, type SidebarRowItem, type SidebarRowItems } from "./row-items";

/** The trailing slot holds one thing, so these are a choice rather than toggles. */
export type SidebarTrailingChoice = Exclude<SidebarWorkspaceTrailing, "none">;

export interface SidebarDisplayPreferences {
  showBackground: boolean;
  toggleBackground: () => void;
  grouping: SidebarGroupMode;
  workspaceSort: SidebarSort;
  setWorkspaceSort: (sort: SidebarSort) => void;
  setGrouping: (mode: SidebarGroupMode) => void;
  titleSource: WorkspaceTitleSource;
  setTitleSource: (source: WorkspaceTitleSource) => void;
  rowItems: SidebarRowItems;
  toggleRowItem: (item: SidebarRowItem) => void;
  /** Workspace row badge items contributed by installed plugins, one per plugin item across hosts. */
  pluginRowBadgeItems: readonly PluginWorkspaceRowBadgeItemGroup[];
  isPluginRowBadgeItemVisible: (key: string) => boolean;
  togglePluginRowBadgeItem: (key: string) => void;
  checksDisplay: SidebarChecksDisplay;
  setChecksDisplay: (display: SidebarChecksDisplay) => void;
  trailing: SidebarWorkspaceTrailing;
  /** Picking the choice that is already showing clears the slot. */
  toggleTrailing: (choice: SidebarTrailingChoice) => void;
  hostFilters: readonly string[];
  toggleHostFilter: (serverId: string) => void;
  clearHostFilters: () => void;
  toggleProjectFilter: (project: SidebarProjectFilterTarget) => void;
  clearProjectFilters: () => void;
  labelFilter: SidebarLabelFilter;
  toggleLabelFilter: (name: string) => void;
  clearLabelFilter: () => void;
}

/**
 * Every decision the sidebar's display-preferences menu can make, behind one interface.
 *
 * Grouping and host filters live in a local zustand store while the title source and row items
 * are synced app settings — a split that exists for good reasons (a filter is transient view
 * state; a preference follows you) and that the menu has no business knowing about. Callers ask
 * this for a value and set it; where it lands is this module's problem.
 */
export function useSidebarDisplayPreferences(): SidebarDisplayPreferences {
  const showBackground = useSidebarViewStore((state) => state.showBackground);
  const toggleBackground = useSidebarViewStore((state) => state.toggleBackground);
  const workspaceSort = useSidebarViewStore((state) => state.workspaceSort);
  const setWorkspaceSort = useSidebarViewStore((state) => state.setWorkspaceSort);
  const grouping = useSidebarViewStore((state) => state.groupMode);
  const setGrouping = useSidebarViewStore((state) => state.setGroupMode);
  const hostFilters = useSidebarViewStore((state) => state.hostFilters);
  const toggleHostFilter = useSidebarViewStore((state) => state.toggleHostFilter);
  const clearHostFilters = useSidebarViewStore((state) => state.clearHostFilters);
  const toggleProjectFilter = useCallback((project: SidebarProjectFilterTarget) => {
    const runtime = getHostRuntimeStore();
    if (!runtime.isHostRegistryLoaded()) return;
    const serverIds = runtime.getHosts().map((host) => host.serverId);
    const directory = useSessionStore.getState();
    // A restored directory can paint before it knows about all the host's projects.
    if (selectHydratedWorkspaceServerIds(directory, serverIds).length !== serverIds.length) {
      return;
    }
    // Resolve the latest full group even when this row only has the visible placements.
    const directoryProjects = selectWorkspaceStructure(
      directory,
      serverIds,
      undefined,
      useLocalProjectLinksStore.getState().links,
    ).projects;
    useSidebarViewStore
      .getState()
      .toggleProjectFilter(project, resolveSidebarProjectFilterHosts(project, directoryProjects));
  }, []);
  const clearProjectFilters = useSidebarViewStore((state) => state.clearProjectFilters);
  const labelFilter = useSidebarViewStore((state) => state.labelFilter);
  const toggleLabelFilter = useSidebarViewStore((state) => state.toggleLabelFilter);
  const clearLabelFilter = useSidebarViewStore((state) => state.clearLabelFilter);

  const {
    settings: {
      workspaceTitleSource,
      sidebarWorkspaceTrailing,
      sidebarRowItems,
      sidebarChecksDisplay,
      sidebarPluginRowBadgeItems,
    },
    updateSettings,
  } = useAppSettings();
  const installedPlugins = useInstalledPlugins();
  const pluginRowBadgeItems = useMemo(
    () => groupPluginWorkspaceRowBadgeItems(installedPlugins),
    [installedPlugins],
  );
  const isPluginRowBadgeItemVisible = useCallback(
    (key: string) => isWorkspaceRowBadgeItemVisible(sidebarPluginRowBadgeItems, key),
    [sidebarPluginRowBadgeItems],
  );
  const togglePluginRowBadgeItem = useCallback(
    (key: string) => {
      void updateSettings({
        sidebarPluginRowBadgeItems: {
          ...sidebarPluginRowBadgeItems,
          [key]: !isWorkspaceRowBadgeItemVisible(sidebarPluginRowBadgeItems, key),
        },
      });
    },
    [updateSettings, sidebarPluginRowBadgeItems],
  );

  const setTitleSource = useCallback(
    (source: WorkspaceTitleSource) => {
      void updateSettings({ workspaceTitleSource: source });
    },
    [updateSettings],
  );

  const toggleRowItem = useCallback(
    (item: SidebarRowItem) => {
      void updateSettings({
        sidebarRowItems: { ...sidebarRowItems, [item]: !sidebarRowItems[item] },
      });
    },
    [updateSettings, sidebarRowItems],
  );

  const setChecksDisplay = useCallback(
    (display: SidebarChecksDisplay) => {
      void updateSettings({ sidebarChecksDisplay: display });
    },
    [updateSettings],
  );

  const toggleTrailing = useCallback(
    (choice: SidebarTrailingChoice) => {
      void updateSettings({
        sidebarWorkspaceTrailing: sidebarWorkspaceTrailing === choice ? "none" : choice,
      });
    },
    [updateSettings, sidebarWorkspaceTrailing],
  );

  return useMemo(
    () => ({
      showBackground,
      toggleBackground,
      grouping,
      workspaceSort,
      setWorkspaceSort,
      setGrouping,
      titleSource: workspaceTitleSource,
      setTitleSource,
      rowItems: sidebarRowItems,
      toggleRowItem,
      pluginRowBadgeItems,
      isPluginRowBadgeItemVisible,
      togglePluginRowBadgeItem,
      checksDisplay: sidebarChecksDisplay,
      setChecksDisplay,
      trailing: sidebarWorkspaceTrailing,
      toggleTrailing,
      hostFilters,
      toggleHostFilter,
      clearHostFilters,
      toggleProjectFilter,
      clearProjectFilters,
      labelFilter,
      toggleLabelFilter,
      clearLabelFilter,
    }),
    [
      showBackground,
      toggleBackground,
      grouping,
      workspaceSort,
      setWorkspaceSort,
      setGrouping,
      workspaceTitleSource,
      setTitleSource,
      sidebarRowItems,
      toggleRowItem,
      pluginRowBadgeItems,
      isPluginRowBadgeItemVisible,
      togglePluginRowBadgeItem,
      sidebarChecksDisplay,
      setChecksDisplay,
      sidebarWorkspaceTrailing,
      toggleTrailing,
      hostFilters,
      toggleHostFilter,
      clearHostFilters,
      toggleProjectFilter,
      clearProjectFilters,
      labelFilter,
      toggleLabelFilter,
      clearLabelFilter,
    ],
  );
}

/**
 * Just the row items, for the row renderers. They re-render per workspace, so they subscribe to
 * the one field they use rather than to every preference in the menu.
 */
export function useSidebarRowItems(): SidebarRowItems {
  const {
    settings: { sidebarRowItems },
  } = useAppSettings();
  return sidebarRowItems ?? DEFAULT_SIDEBAR_ROW_ITEMS;
}

/**
 * Everything the line under a workspace title needs to know, in one read. The two settings are
 * answered together by `selectMetaRowItems`, so asking for them separately would only mean two
 * subscriptions per row for one decision.
 */
export function useSidebarMetaPreferences(): {
  rowItems: SidebarRowItems;
  checksDisplay: SidebarChecksDisplay;
} {
  const {
    settings: { sidebarRowItems, sidebarChecksDisplay },
  } = useAppSettings();
  return useMemo(
    () => ({
      rowItems: sidebarRowItems ?? DEFAULT_SIDEBAR_ROW_ITEMS,
      checksDisplay: sidebarChecksDisplay ?? DEFAULT_SIDEBAR_CHECKS_DISPLAY,
    }),
    [sidebarRowItems, sidebarChecksDisplay],
  );
}
