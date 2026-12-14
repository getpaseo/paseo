import { useCallback, useMemo, useState } from "react";
import { Text, View, type PointerEvent } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { NoProjectFolderIcon } from "@/components/icons/no-project-folder-icon";
import {
  SidebarGroupChevron,
  SidebarGroupNewWorkspaceButton,
  SidebarInlineChevron,
  sidebarGroupStyles,
} from "@/components/sidebar/sidebar-group-header";
import { controlSizingForLayout } from "@/components/ui/control-geometry";
import { DensityIcon } from "@/components/ui/density-icon";
import { isHoverPointer } from "@/components/ui/menu/menu-pointer";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useRevealsWithoutHover } from "@/hooks/hover-reveal";
import { densityIconBox } from "@/styles/density";

/**
 * The header of the group that holds workspaces belonging to no project. It sits among the project
 * headers, folds like them and has their '+', but it is not a project: no project icon, no menu
 * and no drag.
 */
export function NoProjectGroupHeader({
  collapsed,
  onToggleCollapsed,
  onCreateWorkspace,
}: {
  collapsed: boolean;
  onToggleCollapsed: () => void;
  /** Null when no host in reach can start a workspace with no project. */
  onCreateWorkspace: (() => void) | null;
}) {
  const { t } = useTranslation();
  const [isHovered, setIsHovered] = useState(false);
  const revealsWithoutHover = useRevealsWithoutHover();
  const isTouchSizing = controlSizingForLayout(useIsCompactFormFactor()) === "touch";
  const handlePointerEnter = useCallback((event: PointerEvent) => {
    if (isHoverPointer(event)) setIsHovered(true);
  }, []);
  const handlePointerLeave = useCallback((event: PointerEvent) => {
    if (isHoverPointer(event)) setIsHovered(false);
  }, []);
  const rowStyle = useMemo(
    () => [sidebarGroupStyles.header, isHovered && sidebarGroupStyles.headerHovered],
    [isHovered],
  );

  return (
    <View onPointerEnter={handlePointerEnter} onPointerLeave={handlePointerLeave}>
      <PressHighlight
        accessibilityRole="button"
        aria-expanded={!collapsed}
        style={rowStyle}
        highlightStyle={sidebarGroupStyles.headerPressed}
        onPress={onToggleCollapsed}
        testID="sidebar-no-project-group-header"
      >
        {/* Same slot as a project's icon, so the name starts on the project names' rail. */}
        <View style={styles.leadingVisualSlot}>
          <DensityIcon icon={NoProjectFolderIcon} size="md" color="foregroundMuted" />
        </View>
        <View style={styles.titleGroup}>
          <Text style={sidebarGroupStyles.name} numberOfLines={1}>
            {t("sidebar.noProject.title")}
          </Text>
          {isTouchSizing ? <SidebarInlineChevron collapsed={collapsed} /> : null}
        </View>
        <View style={sidebarGroupStyles.trailingActions}>
          {onCreateWorkspace ? (
            <SidebarGroupNewWorkspaceButton
              accessibilityLabel={t("sidebar.noProject.createWorkspace")}
              onPress={onCreateWorkspace}
              visible={isHovered || revealsWithoutHover}
              testID="sidebar-no-project-new-workspace"
            />
          ) : null}
          {isTouchSizing ? null : <SidebarGroupChevron collapsed={collapsed} />}
        </View>
      </PressHighlight>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  leadingVisualSlot: {
    width: densityIconBox("md"),
    height: densityIconBox("md"),
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  titleGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flex: 1,
    minWidth: 0,
  },
}));
