import { useMemo, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { WINDOW_OVERLAY_HOST_DATASET } from "@/components/desktop/titlebar-drag-region";
import { isNative, isWeb } from "@/constants/platform";
import { useIsLeadingResizeActive, useTrailingRegionLayout } from "./provider";
import type { RegionGeometry } from "./types";

export interface RegionSlotProps {
  geometry: RegionGeometry & { readonly suspended?: boolean };
  children: ReactNode;
  testID?: string;
}

/**
 * Primitive 3: Persistent mount host for a shell region (`leading` or `trailing`).
 *
 * Switches `"dock" <-> "overlay" <-> "hidden"` (and compact Settings suspension) strictly in place
 * via layout style so children never unmount, scroll offsets survive 600pt crossings, and RNGH
 * gesture hosts stay attached across Android in-place size changes.
 */
export function RegionSlot({ geometry, children, testID }: RegionSlotProps) {
  const isOverlay = geometry.placement === "overlay" || Boolean(geometry.suspended);
  const isHidden = geometry.placement === "hidden" && !geometry.suspended;
  const isVisible = geometry.visible;
  const isInteractive = geometry.interactive;

  const slotStyle = useMemo(() => {
    if (isOverlay) {
      return [
        styles.overlay,
        { opacity: isVisible ? 1 : 0 },
        // DOM descendants can override pointer-events: none when visually hidden.
        isWeb && !isVisible ? styles.hidden : null,
      ];
    }
    if (isHidden) {
      return styles.hidden;
    }
    return styles.dock;
  }, [isHidden, isOverlay, isVisible]);

  return (
    <View
      collapsable={false}
      testID={testID}
      dataSet={isOverlay && isVisible ? WINDOW_OVERLAY_HOST_DATASET : undefined}
      style={slotStyle}
      pointerEvents={isInteractive ? "box-none" : "none"}
      accessibilityElementsHidden={!isInteractive}
      importantForAccessibility={isInteractive ? "auto" : "no-hide-descendants"}
    >
      {children}
    </View>
  );
}

export interface CenterSlotProps {
  children: ReactNode;
  testID?: string;
}

/**
 * Shell-owned host for the center navigator column (center + trailing row).
 *
 * On native, `react-native-screens` caches a Screen's Yoga width until its post-commit native
 * `onLayout` runs, briefly crushing or clipping the active screen (Workspace, Settings, Schedules,
 * Projects, Open Project) when the leading sidebar docks or yields. Pinning the settled row width
 * from `ShellLayout` while idle lets Yoga commit the exact allocation on Frame 1, while releasing
 * to `flex: 1` during an active leading-sidebar drag so the navigator tracks the live spacer.
 */
export function CenterSlot({ children, testID }: CenterSlotProps) {
  const trailing = useTrailingRegionLayout();
  const isLeadingResizing = useIsLeadingResizeActive();
  const pinnedWidth =
    isNative && !isLeadingResizing && trailing.containerWidth > 0 ? trailing.containerWidth : null;
  const slotStyle = useMemo(
    () => (pinnedWidth !== null ? [styles.center, { width: pinnedWidth }] : styles.center),
    [pinnedWidth],
  );
  return (
    <View collapsable={false} testID={testID} style={slotStyle}>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  dock: {
    position: "relative",
    flexDirection: "row",
    flexShrink: 0,
    minHeight: 0,
  },
  overlay: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 1,
  },
  hidden: {
    display: "none",
  },
  center: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
  },
});
