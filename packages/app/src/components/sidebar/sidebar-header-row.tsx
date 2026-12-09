import { useCallback, useState, type ComponentType, type ReactNode, type Ref } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { HEADER_INNER_HEIGHT, HEADER_INNER_HEIGHT_MOBILE } from "@/constants/layout";
import { DensityIcon } from "@/components/ui/density-icon";
import { PressHighlight } from "@/components/ui/press-highlight";
import { PressRow, PressRowPassThrough } from "@/components/ui/press-row";
import { Shortcut } from "@/components/ui/shortcut";
import { density, densityIconBox } from "@/styles/density";
import type { ShortcutKey } from "@/utils/format-shortcut";

type SidebarHeaderRowVariant = "header" | "compact" | "inline" | "pill";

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
   * "pill": a rounded chip as wide as its content, for rows that wrap side by side.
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
  const [isHovered, setIsHovered] = useState(false);
  const handlePointerEnter = useCallback(() => setIsHovered(true), []);
  const handlePointerLeave = useCallback(() => setIsHovered(false), []);
  const isHighlighted = isHovered || isActive;
  const iconSize = variant === "header" ? "md" : "sm";
  const isPill = variant === "pill";

  let right = trailing ?? null;
  if (right === null && shortcutKeys && isHovered) {
    right = <Shortcut chord={shortcutKeys} />;
  }

  return (
    <View ref={rowRef} collapsable={false} style={getContainerStyle(variant)}>
      <PressRow
        style={[styles.row, isPill && styles.rowPill, isHighlighted && styles.rowHighlighted]}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        onPress={onPress}
        pressTestID={testID}
        nativeID={nativeID}
        accessible
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel ?? label}
        accessibilityState={isActive ? SELECTED_STATE : undefined}
        aria-selected={isActive}
        pressTargetStyle={isPill ? styles.pressTargetPill : styles.pressTarget}
        highlightStyle={styles.rowPressed}
      >
        <PressRowPassThrough style={isPill ? styles.buttonPill : styles.button}>
          <SidebarRowLabel
            icon={icon}
            label={label}
            iconSize={iconSize}
            isHighlighted={isHighlighted}
          />
        </PressRowPassThrough>
        {/* Its own press target, so a press on passive content in the slot presses the row and a
            button inside it presses on its own. */}
        {right === null ? null : (
          <PressHighlight
            onPress={onPress}
            accessible={false}
            focusable={false}
            style={isPill ? styles.trailingPill : styles.trailing}
            highlightStyle={styles.rowPressed}
          >
            {right}
          </PressHighlight>
        )}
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
}: {
  icon: SidebarRowIcon | null;
  label: string;
  iconSize?: "sm" | "md";
  isHighlighted: boolean;
}) {
  return (
    <>
      {icon ? (
        <DensityIcon
          icon={icon}
          size={iconSize}
          color={isHighlighted ? "foreground" : "foregroundMuted"}
        />
      ) : (
        <View style={iconSize === "md" ? styles.iconSpacer : styles.iconSpacerCompact} />
      )}
      <Text style={[styles.label, isHighlighted && styles.labelHighlighted]}>{label}</Text>
    </>
  );
}

const SELECTED_STATE = { selected: true } as const;

const styles = StyleSheet.create((theme) => ({
  container: {
    height: {
      xs: HEADER_INNER_HEIGHT_MOBILE,
      md: HEADER_INNER_HEIGHT,
    },
    paddingHorizontal: theme.spacing[2],
    justifyContent: "center",
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
    userSelect: "none",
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
  containerPill: {
    userSelect: "none",
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    // Same row geometry as the settings sidebar items. Shorter than the header
    // strip so the hover highlight clears the strip's bottom separator.
    minHeight: density.tightRowHeight,
    borderRadius: theme.borderRadius.lg,
  },
  // Tall enough to tap; the label leads at the pill's inset.
  rowPill: {
    minHeight: 44,
    borderRadius: theme.borderRadius.full,
    borderWidth: 1,
    borderColor: theme.colors.borderAccent,
    backgroundColor: theme.colors.surface2,
  },
  rowHighlighted: {
    backgroundColor: theme.colors.surfaceSidebarHover,
  },
  // The workspace rows' pressed fill.
  rowPressed: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
  },
  // The press target follows the row's corners, so the fill and the Android ripple do too.
  pressTarget: {
    borderRadius: theme.borderRadius.lg,
  },
  pressTargetPill: {
    borderRadius: theme.borderRadius.full,
  },
  button: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minHeight: density.tightRowHeight,
    paddingVertical: theme.spacing[1],
    // Match the project rows' inner padding so the icons align on one vertical
    // edge with the list below.
    paddingHorizontal: theme.spacing[2],
  },
  buttonPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    minHeight: 44,
    paddingLeft: theme.spacing[3],
    paddingRight: theme.spacing[3],
  },
  iconSpacer: { width: densityIconBox("md"), height: densityIconBox("md") },
  iconSpacerCompact: { width: densityIconBox("sm"), height: densityIconBox("sm") },
  label: {
    flexShrink: 1,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
  },
  labelHighlighted: {
    color: theme.colors.foreground,
  },
  trailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    paddingRight: theme.spacing[2],
  },
  // The count sits inside the pill, after the label.
  trailingPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    marginLeft: -theme.spacing[1.5],
    paddingRight: theme.spacing[3],
  },
}));

function getContainerStyle(variant: SidebarHeaderRowVariant) {
  switch (variant) {
    case "header":
      return styles.container;
    case "compact":
      return styles.containerCompact;
    case "inline":
      return styles.containerInline;
    case "pill":
      return styles.containerPill;
  }
}
