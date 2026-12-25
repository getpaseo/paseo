import {
  sidebarMetrics,
  SIDEBAR_CONTENT_END_INSET,
  SIDEBAR_TRAILING_CONTROL_GAP,
  TRAILING_GLYPH_INSET,
  trailingRailMargin,
} from "@/components/sidebar/sidebar-metrics";
import { useCallback } from "react";
import { Text, View, type GestureResponderEvent } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import Plus from "lucide-react-native/icons/plus";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import ChevronUp from "lucide-react-native/icons/chevron-up";
import { bySizing, iconSizeFor, TOUCH_TARGET } from "@/components/ui/control-geometry";
import { DensityIcon } from "@/components/ui/density-icon";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

import { isWeb } from "@/constants/platform";
import { densityIconBox } from "@/styles/density";
import { uiMediumFontFamily, type Theme } from "@/styles/theme";

const ThemedPlus = withUnistyles(Plus);
const foregroundColorMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const foregroundMutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/**
 * The shape both groupings share, so a project and a status group read as the same level.
 *
 * A group header starts on the same left edge as the rows under it and is told apart by being
 * shorter and by its muted, heavier name, not by an indent.
 */
export const sidebarGroupStyles = StyleSheet.create((theme) => {
  const metrics = sidebarMetrics(theme.fontSize.base);
  return {
    // Every group block ends with the same space, open or folded, so the gap between two groups,
    // and between the last group and the next section's rule, is this plus a row's own gap.
    block: {
      paddingBottom: metrics.groupPadding,
    },
    header: {
      minHeight: metrics.groupHeight,
      paddingLeft: theme.spacing[2],
      paddingRight: SIDEBAR_CONTENT_END_INSET,
      marginBottom: metrics.itemGap,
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
      fontFamily: uiMediumFontFamily(theme.fontFamily.ui),
      fontSize: metrics.groupFontSize,
      lineHeight: metrics.textLine,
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
    // The '+' and the chevron on the header's right edge.
    trailingActions: {
      flexDirection: "row",
      alignItems: "center",
      gap: SIDEBAR_TRAILING_CONTROL_GAP,
      flexShrink: 0,
    },
    // Optical: nudge the inline chevron down 1pt so its ink midline aligns with the title's x-height.
    inlineChevron: {
      flexShrink: 0,
      transform: [{ translateY: 1 }],
    },
  };
});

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

/**
 * The '+' on a group header that starts a new workspace in that group. Hidden until the header is
 * hovered, unless the pointer cannot hover; its slot is kept so the chevron does not move.
 */
export function SidebarGroupNewWorkspaceButton({
  accessibilityLabel,
  onPress,
  visible,
  testID,
}: {
  accessibilityLabel: string;
  onPress: () => void;
  visible: boolean;
  testID: string;
}) {
  const { t } = useTranslation();
  const pressableStyle = useCallback(
    () => [newWorkspaceStyles.button, !visible && newWorkspaceStyles.hidden],
    [visible],
  );
  const handlePress = useCallback(
    (event: GestureResponderEvent) => {
      // The header behind it folds the group.
      event.stopPropagation();
      onPress();
    },
    [onPress],
  );

  return (
    <View style={newWorkspaceStyles.slot} pointerEvents={visible ? "auto" : "none"}>
      <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
        <TooltipTrigger asChild disabled={!visible}>
          <PressHighlight
            style={pressableStyle}
            onPress={handlePress}
            accessibilityRole={isWeb ? undefined : "button"}
            accessibilityLabel={accessibilityLabel}
            testID={testID}
          >
            {({ hovered, pressed }) => (
              <View
                style={[
                  newWorkspaceStyles.visual,
                  (Boolean(hovered) || pressed) && newWorkspaceStyles.visualHovered,
                ]}
              >
                <ThemedPlus
                  size={15}
                  uniProps={
                    hovered || pressed ? foregroundColorMapping : foregroundMutedColorMapping
                  }
                />
              </View>
            )}
          </PressHighlight>
        </TooltipTrigger>
        <TooltipContent side="bottom" align="center" offset={8}>
          <View style={newWorkspaceStyles.tooltipRow}>
            <Text style={newWorkspaceStyles.tooltipText}>
              {t("sidebar.workspace.actions.newWorkspace")}
            </Text>
          </View>
        </TooltipContent>
      </Tooltip>
    </View>
  );
}

const newWorkspaceStyles = StyleSheet.create((theme) => ({
  slot: {
    width: bySizing({ touch: TOUCH_TARGET, pointer: 24 }),
    height: bySizing({ touch: TOUCH_TARGET, pointer: 24 }),
    marginRight: bySizing({ touch: TRAILING_GLYPH_INSET - TOUCH_TARGET / 2, pointer: 0 }),
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  button: {
    width: bySizing({ touch: TOUCH_TARGET, pointer: 24 }),
    height: bySizing({ touch: TOUCH_TARGET, pointer: 24 }),
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  visual: {
    width: bySizing({ touch: 28, pointer: 24 }),
    height: bySizing({ touch: 28, pointer: 24 }),
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
  },
  visualHovered: {
    backgroundColor: theme.colors.surfaceSidebarHover,
  },
  hidden: {
    opacity: 0,
  },
  tooltipRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  tooltipText: {
    color: theme.colors.foreground,
    fontFamily: theme.fontFamily.ui,
    fontSize: theme.fontSize.base,
  },
}));
