import { createContext, useContext, useMemo, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { WINDOW_OVERLAY_HOST_DATASET } from "@/components/desktop/titlebar-drag-region";
import { isNative, isWeb } from "@/constants/platform";
import { useContentArea, useIsLeadingResizeActive, useTrailingRegionLayout } from "./provider";
import type { RegionGeometry } from "./types";

const CenterSlotActiveContext = createContext(false);

export function resolveCenterSlotPinnedWidth(input: {
  alreadyPinned: boolean;
  nativePlatform: boolean;
  isLeadingResizing: boolean;
  containerWidth: number;
}): number | null {
  if (
    input.alreadyPinned ||
    !input.nativePlatform ||
    input.isLeadingResizing ||
    input.containerWidth <= 0
  ) {
    return null;
  }
  return input.containerWidth;
}

export interface RegionSlotProps {
  geometry: RegionGeometry;
  children: ReactNode;
  testID?: string;
}

/**
 * Primitive 3: Persistent mount host for a shell region (`leading` or `trailing`).
 *
 * Switches `"dock" <-> "overlay" <-> "hidden"` strictly in place
 * via layout style so children never unmount, scroll offsets survive 600pt crossings, and RNGH
 * gesture hosts stay attached across Android in-place size changes.
 */
export function RegionSlot({ geometry, children, testID }: RegionSlotProps) {
  const contentArea = useContentArea();
  const isOverlay = geometry.placement === "overlay";
  const isHidden = geometry.placement === "hidden";
  const isVisible = geometry.visible;
  const isInteractive = geometry.interactive;

  const slotStyle = useMemo(() => {
    if (isOverlay) {
      return [
        styles.overlay,
        {
          left: contentArea.x,
          width: contentArea.width,
          opacity: isVisible ? 1 : 0,
        },
        // DOM descendants can override pointer-events: none when visually hidden.
        isWeb && !isVisible ? styles.hidden : null,
      ];
    }
    if (isHidden) {
      return styles.hidden;
    }
    return styles.dock;
  }, [contentArea.width, contentArea.x, isHidden, isOverlay, isVisible]);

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
 * Shell-owned width pin rendered inside each leaf `react-native-screens` `<Screen>` via
 * `ThemedStack`'s `screenLayout`.
 *
 * On native, `RNSScreenComponentDescriptor::adopt()` sizes each `<Screen>` shadow node from native
 * `stateData.frameSize` rather than its parent View, so a width wrapper outside the navigator is a
 * no-op on Frame 1 when the leading sidebar docks or yields. Pinning `trailing.containerWidth`
 * inside the leaf `<Screen>` boundary lets Yoga commit the exact allocation on Frame 1 across
 * Workspace, Settings, Schedules, Projects, and Open Project, while releasing to `flex: 1` during
 * an active leading-sidebar drag. `CenterSlotActiveContext` ensures any nested `ThemedStack` inside
 * an already-pinned screen never over-pins a narrower sub-pane.
 */
export function CenterSlot({ children, testID }: CenterSlotProps) {
  const alreadyPinned = useContext(CenterSlotActiveContext);
  const trailing = useTrailingRegionLayout();
  const isLeadingResizing = useIsLeadingResizeActive();
  // The pin is window width minus side insets. Where those insets disagree with the room
  // Android really gave the screen (camera cutout in landscape), `maxWidth` keeps the
  // right edge visible.
  const pinnedWidth = resolveCenterSlotPinnedWidth({
    alreadyPinned,
    nativePlatform: isNative,
    isLeadingResizing,
    containerWidth: trailing.containerWidth,
  });
  const slotStyle = useMemo(
    () =>
      pinnedWidth !== null
        ? [styles.center, { width: pinnedWidth, maxWidth: "100%" as const }]
        : styles.center,
    [pinnedWidth],
  );
  return (
    <CenterSlotActiveContext.Provider value={true}>
      <View collapsable={false} testID={testID} style={slotStyle}>
        {children}
      </View>
    </CenterSlotActiveContext.Provider>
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
    bottom: 0,
    overflow: "hidden",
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
