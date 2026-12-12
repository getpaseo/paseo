import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import ChevronUp from "lucide-react-native/icons/chevron-up";
import { iconSizeFor } from "@/components/ui/control-geometry";
import { DensityIcon } from "@/components/ui/density-icon";
import {
  SIDEBAR_CONTENT_END_INSET,
  sidebarScale,
  scaleSidebarMetric,
  scaleSidebarLayout,
  SIDEBAR_GROUP_HEADER_HEIGHT,
  trailingRailMargin,
} from "@/components/sidebar/sidebar-metrics";
import { densityIconBox } from "@/styles/density";

/**
 * The shape both groupings share, so a project and a status group read as the same level.
 *
 * A group header starts on the same left edge as the rows under it and is told apart by being
 * shorter and by its muted, heavier name, not by an indent.
 */
export const sidebarGroupStyles = StyleSheet.create((theme) => ({
  // Every group block ends with the same space, open or folded, so the gap between two groups,
  // and between the last group and the next section's rule, is this plus a row's own 2pt: 16.
  block: {
    paddingBottom: theme.spacing[3.5],
  },
  header: {
    minHeight: scaleSidebarLayout(SIDEBAR_GROUP_HEADER_HEIGHT, sidebarScale(theme.fontSize.base)),
    paddingLeft: theme.spacing[2],
    paddingRight: SIDEBAR_CONTENT_END_INSET,
    marginBottom: theme.spacing[0.5],
    borderRadius: theme.borderRadius.lg,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    userSelect: "none",
  },
  headerHovered: {
    backgroundColor: theme.colors.surfaceSidebarHover,
  },
  headerPressed: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
  },
  // Between the row title's 14 and the section title's 12; there is no token at 13. The section
  // titles' muted colour, never brighter than a row title: the rows are what the list is for.
  name: {
    color: theme.colors.foregroundMuted,
    fontSize: scaleSidebarMetric(13, sidebarScale(theme.fontSize.base)),
    lineHeight: scaleSidebarMetric(16, sidebarScale(theme.fontSize.base)),
    fontWeight: theme.fontWeight.medium,
    minWidth: 0,
    flexShrink: 1,
  },
  // Pushed past the name to the right edge, centred on the trailing glyph rail.
  chevron: {
    width: densityIconBox("sm"),
    alignItems: "center",
    marginLeft: "auto",
    marginRight: trailingRailMargin(iconSizeFor("sm")),
  },
  // Optical: nudge the inline chevron down 1pt so its ink midline aligns with the title's x-height.
  inlineChevron: {
    flexShrink: 0,
    transform: [{ translateY: 1 }],
  },
}));

/**
 * The fold state inline after a section or group title: passive chrome behind the muted title.
 */
export function SidebarInlineChevron({
  collapsed,
  opens = "down",
  testID,
}: {
  collapsed: boolean;
  opens?: "down" | "up";
  testID?: string;
}) {
  return (
    <View style={sidebarGroupStyles.inlineChevron} aria-hidden testID={testID}>
      <DensityIcon icon={chevronIcon(collapsed, opens)} size="xs" color="foregroundExtraMuted" />
    </View>
  );
}

/**
 * The fold state on a group header's right edge, always shown: it is what tells a group header
 * from a row. Down while the group is open, right while it is folded.
 */
export function SidebarGroupChevron({
  collapsed,
  hidden = false,
  opens = "down",
  color = "foregroundMuted",
  testID = "sidebar-group-chevron",
}: {
  collapsed: boolean;
  /** Where the group's rows appear when it opens: open, the chevron points at them. */
  opens?: "down" | "up";
  /** Keeps the slot, without a glyph, for a header that has nothing to fold. */
  hidden?: boolean;
  color?: "foregroundMuted" | "foreground";
  testID?: string;
}) {
  if (hidden) return <View style={sidebarGroupStyles.chevron} />;
  return (
    <View style={sidebarGroupStyles.chevron} pointerEvents="none" aria-hidden testID={testID}>
      <DensityIcon icon={chevronIcon(collapsed, opens)} size="sm" color={color} />
    </View>
  );
}

function chevronIcon(collapsed: boolean, opens: "down" | "up") {
  if (collapsed) return ChevronRight;
  return opens === "up" ? ChevronUp : ChevronDown;
}
