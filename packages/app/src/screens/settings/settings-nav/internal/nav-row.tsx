import { useCallback, useMemo, useState, type ReactNode, type Ref } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AppearanceText as Text } from "@/appearance/text";
import { sidebarMetrics, SIDEBAR_ITEM_HIT_SLOP } from "@/components/sidebar/sidebar-metrics";
import { DensityIcon } from "@/components/ui/density-icon";
import { PressRow } from "@/components/ui/press-row";
import type { NavIcon } from "./pages";

interface NavRowProps {
  label: string;
  /** Set this or `leading`, which draws its own state. */
  icon?: NavIcon;
  leading?: ReactNode;
  trailingIcon?: NavIcon;
  onPress: () => void;
  selected?: boolean;
  /** Dimmed and inert, such as a page of a host that is offline. */
  disabled?: boolean;
  /** `rail` is a line of the desktop sidebar; `tile` is one of a phone's stacked tiles. */
  frame: "rail" | "tile";
  testID: string;
  ref?: Ref<View>;
}

/** A row of the Settings navigation. */
export function NavRow({
  label,
  icon,
  leading,
  trailingIcon,
  onPress,
  selected = false,
  disabled = false,
  frame,
  testID,
  ref,
}: NavRowProps) {
  const [hovered, setHovered] = useState(false);
  const onPointerEnter = useCallback(() => setHovered(true), []);
  const onPointerLeave = useCallback(() => setHovered(false), []);
  const accessibilityState = useMemo(() => ({ selected, disabled }), [disabled, selected]);
  const isTile = frame === "tile";
  const trailing = useMemo(
    () =>
      trailingIcon ? (
        <DensityIcon
          icon={trailingIcon}
          size="sm"
          color={selected ? "foreground" : "foregroundMuted"}
        />
      ) : null,
    [selected, trailingIcon],
  );
  return (
    <PressRow
      ref={ref}
      style={[
        isTile ? styles.tile : styles.rail,
        hovered && !disabled && styles.hovered,
        selected && styles.selected,
        disabled && styles.disabled,
      ]}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onPress={onPress}
      disabled={disabled}
      hitSlop={isTile ? undefined : SIDEBAR_ITEM_HIT_SLOP}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={accessibilityState}
      aria-current={selected ? "page" : undefined}
      pressTargetStyle={isTile ? undefined : styles.railPressTarget}
      highlightStyle={styles.selected}
      contentStyle={[styles.content, isTile ? styles.tileContent : styles.railContent]}
      trailing={trailing}
      pressTestID={testID}
    >
      {icon ? (
        <DensityIcon icon={icon} size="md" color={selected ? "foreground" : "foregroundMuted"} />
      ) : (
        leading
      )}
      <Text
        style={[
          styles.label,
          isTile ? styles.tileLabel : styles.railLabel,
          selected && styles.labelSelected,
        ]}
        numberOfLines={1}
        aria-hidden
      >
        {label}
      </Text>
    </PressRow>
  );
}

const styles = StyleSheet.create((theme) => {
  const metrics = sidebarMetrics(theme.fontSize.base);
  return {
    rail: {
      flexDirection: "row",
      alignItems: "center",
      minHeight: metrics.compactHeight,
      marginBottom: metrics.itemGap,
      paddingHorizontal: theme.spacing[2],
      borderRadius: theme.borderRadius.lg,
      userSelect: "none",
    },
    railPressTarget: {
      borderRadius: theme.borderRadius.lg,
    },
    tile: {
      flexDirection: "row",
      alignItems: "center",
      minHeight: 52,
      paddingHorizontal: theme.spacing[4],
      backgroundColor: theme.colors.surface1,
      userSelect: "none",
    },
    content: {
      flex: 1,
      minWidth: 0,
      alignItems: "center",
    },
    railContent: {
      gap: theme.spacing[2],
    },
    tileContent: {
      gap: theme.spacing[3],
    },
    hovered: {
      backgroundColor: theme.colors.surfaceSidebarHover,
    },
    selected: {
      backgroundColor: theme.colors.surfaceSidebarSelected,
    },
    disabled: {
      opacity: theme.opacity[50],
    },
    label: {
      flex: 1,
      minWidth: 0,
      color: theme.colors.foregroundMuted,
      fontWeight: theme.fontWeight.normal,
    },
    labelSelected: {
      color: theme.colors.foreground,
    },
    railLabel: {
      fontSize: theme.fontSize.base,
    },
    tileLabel: {
      fontSize: theme.fontSize.lg,
    },
  };
});
