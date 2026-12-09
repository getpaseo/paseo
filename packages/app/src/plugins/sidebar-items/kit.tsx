import type { SidebarRowProps } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SidebarHeaderRow } from "@/components/sidebar/sidebar-header-row";
import { Pill, PillIcon } from "@/components/ui/pill";
import { SidebarSeparator as AppSidebarSeparator } from "@/components/sidebar/sidebar-separator";
import { parsePluginIcon, pluginIconComponent } from "../icons";
import { useSidebarItemFrame } from "./frame";

/**
 * An item may render several rows. Any press inside a row, on the row or on its trailing content,
 * makes that row the popover anchor: the capture-phase responder check runs before the pressed
 * child claims the touch (native and web), and returns false so the child still handles it.
 */
export function SidebarRow({ id, icon, label, onPress, active, trailing }: SidebarRowProps) {
  const frame = useSidebarItemFrame("SidebarRow");
  const { anchorTo, offerAnchor, releaseAnchor, claimPill, presentation } = frame;
  const rowRef = useRef<View | null>(null);
  useLayoutEffect(() => {
    if (presentation === "pill") claimPill();
  }, [claimPill, presentation]);
  useEffect(() => {
    const node = rowRef.current;
    offerAnchor(node);
    return () => releaseAnchor(node);
  }, [offerAnchor, releaseAnchor]);
  const anchorHere = useCallback(() => {
    anchorTo(rowRef.current);
    return false;
  }, [anchorTo]);
  // Rows get their icon at render, not registration, so an invalid icon throws to the item's boundary.
  const iconComponent = useMemo(
    () => (icon ? pluginIconComponent(parsePluginIcon("Sidebar row", icon)) : null),
    [icon],
  );
  // Keyboard activation skips the responder system, so the row's own press anchors as well.
  const handlePress = useCallback(() => {
    anchorTo(rowRef.current);
    onPress();
  }, [anchorTo, onPress]);
  const testID = id ? `${frame.testID}-${id}` : frame.testID;
  const pillIcon = useMemo(
    () => (iconComponent ? <PillIcon icon={iconComponent} selected={active} /> : undefined),
    [active, iconComponent],
  );
  return (
    <View ref={rowRef} collapsable={false} onStartShouldSetResponderCapture={anchorHere}>
      {presentation === "pill" ? (
        <Pill
          icon={pillIcon}
          label={label ?? frame.title}
          trailing={trailing}
          selected={active}
          touchLine
          onPress={handlePress}
          testID={testID}
          accessibilityRole="button"
          accessibilityLabel={label ?? frame.title}
          accessibilityState={active ? SELECTED_STATE : undefined}
        />
      ) : (
        <SidebarHeaderRow
          icon={iconComponent}
          label={label ?? frame.title}
          onPress={handlePress}
          isActive={active}
          trailing={trailing}
          testID={testID}
          variant={ROW_VARIANTS[presentation]}
        />
      )}
    </View>
  );
}

const SELECTED_STATE = { selected: true } as const;

const ROW_VARIANTS = {
  row: "compact",
  inline: "inline",
  menu: "inline",
} as const;

/**
 * The sidebar's separator line, run edge to edge across the section like the app's own. Pills
 * wrap side by side, so between them it draws nothing.
 */
export function SidebarSeparator() {
  const frame = useSidebarItemFrame("SidebarSeparator");
  if (frame.presentation === "pill") return null;
  return (
    <View style={frame.presentation === "row" ? styles.header : styles.footer}>
      <AppSidebarSeparator />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  // Header rows fill the sidebar width; the gap between them is 2px.
  header: {
    marginVertical: theme.spacing[1],
  },
  // The footer pads its rows by `spacing[2]` and spaces them `spacing[1]` apart.
  footer: {
    marginHorizontal: -theme.spacing[2],
    marginVertical: theme.spacing[0.5],
  },
}));
