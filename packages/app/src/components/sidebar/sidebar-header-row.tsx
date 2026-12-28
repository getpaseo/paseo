import {
  sidebarMetrics,
  SIDEBAR_ITEM_HIT_SLOP,
  SIDEBAR_ONE_LINE_ROW_HEIGHT,
} from "@/components/sidebar/sidebar-metrics";
import {
  useCallback,
  useMemo,
  useState,
  type ComponentType,
  type ReactNode,
  type Ref,
} from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  HEADER_INNER_HEIGHT,
  HEADER_INNER_HEIGHT_MOBILE,
  useIsCompactFormFactor,
} from "@/constants/layout";
import { useSidebarSurface, useSidebarSurfaceStyles } from "@/components/sidebar-surface";
import { isWeb } from "@/constants/platform";
import { DensityIcon } from "@/components/ui/density-icon";
import { PressHighlight } from "@/components/ui/press-highlight";
import { PressRow } from "@/components/ui/press-row";
import { Shortcut } from "@/components/ui/shortcut";

import { densityIconBox, type DensityIconSizes } from "@/styles/density";
import type { ShortcutKey } from "@/utils/format-shortcut";

type SidebarHeaderRowVariant = "header" | "compact" | "inline";

export type SidebarRowIcon = ComponentType<{ size: number; color: string }>;

interface SidebarHeaderRowProps {
  icon: SidebarRowIcon | null;
  label: string;
  onPress: () => void;
  isActive?: boolean;
  testID?: string;
  nativeID?: string;
  accessibilityLabel?: string;
  /**
   * "header" (default): a sidebar-height row with its own bottom separator —
   * the lone header at the top of a sidebar (settings "Back to workspace").
   * "compact": a row with no separator, for entries that
   * sit in a header group whose wrapper owns the single divider.
   * "inline": a full-width row with no inset, for a row inside a padded container such as the
   * sidebar footer.
   */
  variant?: SidebarHeaderRowVariant;
  /** Shown in the right slot while the row is hovered, when `trailing` is not set. */
  shortcutKeys?: ShortcutKey[][] | null;
  /**
   * The right slot. A sibling of the row's button, never inside it (web cannot nest buttons). A
   * press on the slot presses the row; a button inside it presses on its own.
   */
  trailing?: ReactNode;
  rowRef?: Ref<View>;
}

export function SidebarHeaderRow({
  icon,
  label,
  onPress,
  isActive = false,
  testID,
  nativeID,
  accessibilityLabel,
  variant = "header",
  shortcutKeys = null,
  trailing,
  rowRef,
}: SidebarHeaderRowProps) {
  const isCompact = useIsCompactFormFactor();
  const surface = useSidebarSurface();
  const surfaceStyles = useSidebarSurfaceStyles();
  const [isHovered, setIsHovered] = useState(false);
  const handlePointerEnter = useCallback(() => setIsHovered(true), []);
  const handlePointerLeave = useCallback(() => setIsHovered(false), []);
  const useCssWebHover = isWeb && !shortcutKeys && trailing == null;
  const isHighlighted = (!useCssWebHover && isHovered) || isActive;
  const iconSize = ROW_ICON_SIZES[variant];

  let right = trailing ?? null;
  if (right === null && shortcutKeys && isHovered) {
    right = <Shortcut chord={shortcutKeys} />;
  }

  // Its own press target, so a press on passive content in the slot presses the row and a button
  // inside it presses on its own.
  const actionSlot = useMemo(
    () =>
      right === null ? null : (
        <PressHighlight
          onPress={onPress}
          accessible={false}
          focusable={false}
          style={styles.trailing}
          highlightStyle={surfaceStyles.selected}
        >
          {right}
        </PressHighlight>
      ),
    [right, onPress, surfaceStyles.selected],
  );

  return (
    <View ref={rowRef} collapsable={false} style={getContainerStyle(variant, isCompact)}>
      <PressRow
        style={[
          styles.row,
          variant === "compact" && styles.rowCompact,
          isHighlighted && surfaceStyles.hover,
          useCssWebHover && styles.rowWebFeedback(isActive, surface === "surface0"),
        ]}
        onPointerEnter={useCssWebHover ? undefined : handlePointerEnter}
        onPointerLeave={useCssWebHover ? undefined : handlePointerLeave}
        onPress={onPress}
        hitSlop={SIDEBAR_ITEM_HIT_SLOP}
        pressTestID={testID}
        nativeID={nativeID}
        accessible
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel ?? label}
        accessibilityState={isActive ? SELECTED_STATE : undefined}
        aria-selected={isActive}
        pressTargetStyle={styles.pressTarget}
        highlightStyle={surfaceStyles.selected}
        contentStyle={[styles.button, variant === "compact" && styles.buttonCompact]}
        actions={actionSlot}
      >
        <SidebarRowLabel
          icon={icon}
          label={label}
          iconSize={iconSize}
          isHighlighted={isHighlighted}
          inheritWebColor={useCssWebHover}
        />
      </PressRow>
    </View>
  );
}

/**
 * A sidebar row's icon and label, muted until the row is highlighted. A row with its own button
 * lays them out in a row with a `theme.spacing[2]` gap.
 */
export function SidebarRowLabel({
  icon,
  label,
  iconSize = "sm",
  isHighlighted,
  inheritWebColor = false,
}: {
  icon: SidebarRowIcon | null;
  label: string;
  iconSize?: DensityIconSizes;
  isHighlighted: boolean;
  inheritWebColor?: boolean;
}) {
  const themeColor = isHighlighted ? "foreground" : "foregroundMuted";
  return (
    <>
      {icon ? (
        <DensityIcon
          icon={icon}
          size={iconSize}
          color={inheritWebColor ? "currentColor" : themeColor}
        />
      ) : (
        <View style={styles.iconSpacer(iconSize)} />
      )}
      <Text
        style={[
          styles.label,
          inheritWebColor ? styles.inheritWebColor : isHighlighted && styles.labelHighlighted,
        ]}
      >
        {label}
      </Text>
    </>
  );
}

const SELECTED_STATE = { selected: true } as const;

/**
 * Touch-sized, every row's icon is `md`, so it fills the avatar rail and the label starts on the
 * titles' rail. Compact header rows also keep `md` (`16pt`) on pointer so plugin labels land on the
 * same title rail (`x=40`) as workspace rows.
 */
const ROW_ICON_SIZES: Record<SidebarHeaderRowVariant, DensityIconSizes> = {
  header: "md",
  compact: "md",
  inline: { touch: "md", pointer: "sm" },
};

const styles = StyleSheet.create((theme) => {
  const metrics = sidebarMetrics(theme.fontSize.base);
  return {
    container: {
      paddingHorizontal: theme.spacing[2],
      justifyContent: "center",
      borderBottomWidth: 1,
      borderBottomColor: theme.colors.border,
      userSelect: "none",
    },
    containerHeightCompact: {
      height: HEADER_INNER_HEIGHT_MOBILE,
    },
    containerHeightWide: {
      height: HEADER_INNER_HEIGHT,
    },
    containerCompact: {
      paddingHorizontal: theme.spacing[2],
      justifyContent: "center",
      userSelect: "none",
    },
    containerInline: {
      width: "100%",
      justifyContent: "center",
      userSelect: "none",
    },
    row: {
      flexDirection: "row",
      alignItems: "center",
      // A sidebar list's one-line row. Shorter than the header strip, so the hover highlight clears
      // the strip's bottom separator.
      minHeight: SIDEBAR_ONE_LINE_ROW_HEIGHT,
      borderRadius: theme.borderRadius.lg,
    },
    rowWebFeedback: (isActive: boolean, isOverlay: boolean) => ({
      _web: {
        color: isActive ? theme.colors.foreground : theme.colors.foregroundMuted,
        _hover: {
          backgroundColor: isOverlay ? theme.colors.surfaceHover : theme.colors.surfaceSidebarHover,
          color: theme.colors.foreground,
        },
        _active: {
          backgroundColor: isOverlay
            ? theme.colors.surfaceSelected
            : theme.colors.surfaceSidebarSelected,
        },
      },
    }),
    // The press target follows the row's corners, so the fill and the Android ripple do too.
    pressTarget: {
      borderRadius: theme.borderRadius.lg,
    },
    button: {
      flex: 1,
      minWidth: 0,
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[2],
      minHeight: SIDEBAR_ONE_LINE_ROW_HEIGHT,
      paddingVertical: theme.spacing[1],
      // Match the project rows' inner padding so the icons align on one vertical
      // edge with the list below.
      paddingHorizontal: theme.spacing[2],
    },
    rowCompact: {
      minHeight: metrics.compactHeight,
    },
    buttonCompact: {
      minHeight: metrics.compactHeight,
      paddingVertical: metrics.compactPadding,
    },
    iconSpacer: (size: DensityIconSizes) => ({
      width: densityIconBox(size),
      height: densityIconBox(size),
    }),
    label: {
      flexShrink: 1,
      fontSize: theme.fontSize.base,
      fontWeight: theme.fontWeight.normal,
      color: theme.colors.foregroundMuted,
    },
    inheritWebColor: { _web: { color: "inherit" } },
    labelHighlighted: {
      color: theme.colors.foreground,
    },
    trailing: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[1],
      paddingRight: theme.spacing[2],
    },
  };
});

function getContainerStyle(variant: SidebarHeaderRowVariant, isCompact: boolean) {
  switch (variant) {
    case "header":
      return [
        styles.container,
        isCompact ? styles.containerHeightCompact : styles.containerHeightWide,
      ];
    case "compact":
      return styles.containerCompact;
    case "inline":
      return styles.containerInline;
  }
}
