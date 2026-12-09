import { useMemo, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { WINDOW_OVERLAY_HOST_DATASET } from "@/components/desktop/titlebar-drag-region";
import { isWeb } from "@/constants/platform";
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
});
