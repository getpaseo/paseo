import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import { bySizing, TOUCH_TARGET } from "@/components/ui/control-geometry";
import { DensityIcon } from "@/components/ui/density-icon";
import { densityIconBox } from "@/styles/density";

/**
 * The trailing chevron of a group header (a project, or a status under Group: Status). A collapsed
 * group always shows it, so a folded group says so without a hover; an open one shows it only
 * while hovered, next to the header's other actions.
 */
export function SidebarGroupChevron({
  collapsed,
  hovered,
  testID,
}: {
  collapsed: boolean;
  hovered: boolean;
  testID?: string;
}) {
  if (!collapsed && !hovered) return null;
  return (
    <View style={sidebarGroupStyles.chevronSlot} pointerEvents="none" testID={testID}>
      <DensityIcon
        icon={collapsed ? ChevronRight : ChevronDown}
        size="sm"
        color="foregroundMuted"
      />
    </View>
  );
}

/**
 * The shape both groupings share, so a project and a status group read as the same level.
 *
 * A group header starts on the same left edge as the rows under it and is told apart by being
 * shorter and by its heavier name, not by an indent.
 */
export const sidebarGroupStyles = StyleSheet.create((theme) => ({
  // Every group block ends with the same space, open or folded, so the gap between two groups,
  // and between the last group and the next section's rule, is this plus a row's own 2pt.
  block: {
    paddingBottom: theme.spacing[2],
  },
  header: {
    minHeight: bySizing({ touch: TOUCH_TARGET, pointer: 30 }),
    paddingHorizontal: theme.spacing[2],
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
  // Between the row title's 14 and the section title's 12; there is no token at 13.
  name: {
    color: theme.colors.foreground,
    opacity: 0.92,
    fontSize: 13,
    lineHeight: 16,
    fontWeight: theme.fontWeight.semibold,
    minWidth: 0,
    flexShrink: 1,
  },
  chevronSlot: {
    width: densityIconBox("md"),
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
}));
