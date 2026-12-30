import {
  sidebarMetrics,
  SIDEBAR_CONTENT_END_INSET,
  SIDEBAR_ITEM_HIT_SLOP,
} from "@/components/sidebar/sidebar-metrics";
import { type ComponentType, useCallback } from "react";
import EyeOff from "lucide-react-native/icons/eye-off";
import FolderPlus from "lucide-react-native/icons/folder-plus";
import FunnelX from "lucide-react-native/icons/funnel-x";
import Import from "lucide-react-native/icons/import";
import { useTranslation } from "react-i18next";
import { type PressableStateCallbackType, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";

import { useSidebarSurfaceStyles } from "@/components/sidebar-surface";
import { DensityIcon } from "@/components/ui/density-icon";
import { PressHighlight as Pressable } from "@/components/ui/press-highlight";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useGetCurrentRouteLocation } from "@/navigation/route-location";
import { openSettingsFromSidebar } from "@/navigation/settings-navigation";
import { getSettingsSidebarWorkspace } from "@/navigation/settings-presentation";
import { densityIconBox } from "@/styles/density";
import { buildProjectsSettingsRoute } from "@/utils/host-routes";

function SidebarEmptyActionRow({
  icon,
  title,
  description,
  onPress,
  testID,
}: {
  icon: ComponentType<{ size: number; color: string; strokeWidth?: number }>;
  title: string;
  description: string;
  onPress?: () => void;
  testID: string;
}) {
  const surfaceStyles = useSidebarSurfaceStyles();
  const rowStyle = useCallback(
    ({ hovered = false, pressed }: PressableStateCallbackType & { hovered?: boolean }) => [
      styles.row,
      hovered && !pressed && surfaceStyles.hover,
    ],
    [surfaceStyles.hover],
  );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityHint={description}
      hitSlop={SIDEBAR_ITEM_HIT_SLOP}
      onPress={onPress}
      style={rowStyle}
      highlightStyle={surfaceStyles.selected}
      testID={testID}
    >
      {({ hovered, pressed }) => {
        const lit = Boolean(hovered) || pressed;
        return (
          <>
            <View style={styles.iconSlot} aria-hidden>
              <DensityIcon icon={icon} size="md" color={lit ? "foreground" : "foregroundMuted"} />
            </View>
            <View style={styles.copy}>
              <Text style={[styles.title, lit && styles.titleLit]}>{title}</Text>
              <Text style={styles.description} numberOfLines={1}>
                {description}
              </Text>
            </View>
          </>
        );
      }}
    </Pressable>
  );
}

/**
 * Empty states are bodies, not screens: a list mode renders one where its groups would go, inside its own
 * scroll and below the section header it already owns. The header carries the display menu's
 * trigger, and an empty state that replaces the list rather than its body takes the header with
 * it — which is how filtering the last row away used to close the menu you were filtering from.
 */
export function SidebarFilterEmptyState() {
  const { t } = useTranslation();
  const clearLabelFilter = useSidebarViewStore((state) => state.clearLabelFilter);
  const clearProjectFilters = useSidebarViewStore((state) => state.clearProjectFilters);
  // Clears every filter that can empty the list, not just the one that did. The row names no
  // filter, so a Clear that undid only one of two active filters would leave it on screen looking
  // like it had failed.
  const clearFilters = useCallback(() => {
    clearLabelFilter();
    clearProjectFilters();
  }, [clearLabelFilter, clearProjectFilters]);

  return (
    <View style={styles.list} testID="sidebar-filter-empty-state">
      <SidebarEmptyActionRow
        icon={FunnelX}
        title={t("sidebar.filterEmpty.clear")}
        description={t("sidebar.filterEmpty.title")}
        onPress={clearFilters}
        testID="sidebar-empty-clear-filters"
      />
    </View>
  );
}

export function SidebarProjectEmptyState({
  onAddProject,
  onImportSession,
}: {
  onAddProject?: () => void;
  onImportSession?: () => void;
}) {
  const { t } = useTranslation();

  return (
    <View style={styles.list} testID="sidebar-project-empty-state">
      <SidebarEmptyActionRow
        icon={FolderPlus}
        title={t("sidebar.actions.addProject")}
        description={t("sidebar.project.empty.addProjectDescription")}
        onPress={onAddProject}
        testID="sidebar-empty-add-project"
      />
      <SidebarEmptyActionRow
        icon={Import}
        title={t("importSession.title")}
        description={t("sidebar.project.empty.importSessionDescription")}
        onPress={onImportSession}
        testID="sidebar-empty-import-session"
      />
    </View>
  );
}

export function SidebarHiddenProjectsEmptyState({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const getRouteLocation = useGetCurrentRouteLocation();
  const openProjects = useCallback(() => {
    const { activeWorkspace, isSettingsRoute, pathname } = getRouteLocation();
    openSettingsFromSidebar({
      workspace: activeWorkspace ?? getSettingsSidebarWorkspace({ isSettingsRoute, isCompact }),
      isCompact,
      currentPathname: pathname,
      route: buildProjectsSettingsRoute(serverId),
    });
  }, [getRouteLocation, isCompact, serverId]);

  return (
    <View style={styles.list}>
      <SidebarEmptyActionRow
        icon={EyeOff}
        title={t("settings.project.visibility.manage")}
        description={t("settings.project.visibility.empty")}
        onPress={openProjects}
        testID="sidebar-empty-manage-projects"
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => {
  const metrics = sidebarMetrics(theme.fontSize.base);
  return {
    list: {
      minWidth: 0,
    },
    // Matches a sidebar workspace row's geometry, rails, radius, and hover/press fills.
    row: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: theme.spacing[2],
      minHeight: metrics.rowHeight,
      marginBottom: metrics.itemGap,
      paddingVertical: metrics.rowPadding,
      paddingLeft: theme.spacing[2],
      paddingRight: SIDEBAR_CONTENT_END_INSET,
      borderRadius: theme.borderRadius.lg,
      userSelect: "none",
    },
    iconSlot: {
      width: densityIconBox("md"),
      height: metrics.titleLine,
      flexShrink: 0,
      alignItems: "center",
      justifyContent: "center",
    },
    copy: {
      flex: 1,
      minWidth: 0,
    },
    title: {
      color: theme.colors.foreground,
      fontSize: theme.fontSize.base,
      fontWeight: theme.fontWeight.normal,
      lineHeight: metrics.titleLine,
      opacity: 0.76,
    },
    titleLit: {
      opacity: 1,
    },
    description: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
      lineHeight: metrics.metaLine,
    },
  };
});
