import { useId, useLayoutEffect, useMemo, type ComponentProps, type ReactNode } from "react";
import { Pressable, StyleSheet } from "react-native";
import { GestureDetector, type GestureType } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { isWeb } from "@/constants/platform";
import { useLeadingRegionLayout } from "@/shell-layout/provider";
import { useViewportSnapshot } from "@/shell-layout/viewport-context";
import { useWindowChromeCorners, WindowChromeRootRegion } from "@/utils/desktop-window";
import { usePanelStore, type MobilePanelView } from "@/stores/panel-store";
import { getMobilePanelFrame, isMobilePanelOverlayInteractive } from "./model";
import { useIsMobilePanelActive, useMobilePanelsRuntime } from "./provider";

type OverlayPanel = Exclude<MobilePanelView, "agent">;

interface MobilePanelOverlayProps {
  children: ReactNode;
  closeGesture: GestureType;
  panel: OverlayPanel;
  presentation?: "overlay" | "dock";
  dockVisible?: boolean;
  frameStyle?: ComponentProps<typeof Animated.View>["style"];
  panelStyle?: ComponentProps<typeof Animated.View>["style"];
}

export function MobilePanelOverlay({
  children,
  closeGesture,
  panel,
  panelStyle,
  presentation = "overlay",
  dockVisible = false,
  frameStyle,
}: MobilePanelOverlayProps) {
  const { motionState, position } = useMobilePanelsRuntime();
  const { width: leftPanelWidth } = useLeadingRegionLayout();
  const { width: windowWidth } = useViewportSnapshot();
  const showMobileAgent = usePanelStore((state) => state.showMobileAgent);
  const overlayOpen = useIsMobilePanelActive(panel);
  const inheritedCorners = useWindowChromeCorners();
  const docked = presentation === "dock";
  const isOpen = docked ? dockVisible : overlayOpen;
  const hostId = useId();
  const isLeft = panel === "agent-list";
  const width = isLeft ? leftPanelWidth : windowWidth;

  // Keep docked/width projection in SharedValues synced in useLayoutEffect so dock <-> overlay
  // transitions and resizes update synchronously before paint without post-paint useEffect
  // mapper tear-down/re-registration.
  const dockedShared = useSharedValue(docked);
  const widthShared = useSharedValue(width);
  useLayoutEffect(() => {
    dockedShared.value = docked;
    widthShared.value = width;
  }, [docked, dockedShared, width, widthShared]);

  const sidebarAnimatedStyle = useAnimatedStyle(() => {
    if (dockedShared.value) return { transform: [{ translateX: 0 }] };
    const frame = getMobilePanelFrame(position.value, widthShared.value);
    return {
      transform: [{ translateX: isLeft ? frame.leftTranslateX : frame.rightTranslateX }],
    };
  }, [dockedShared, isLeft, position, widthShared]);

  const backdropAnimatedStyle = useAnimatedStyle(() => {
    if (dockedShared.value) return { opacity: 0 };
    const frame = getMobilePanelFrame(position.value, widthShared.value);
    return { opacity: isLeft ? frame.leftBackdropOpacity : frame.rightBackdropOpacity };
  }, [dockedShared, isLeft, position, widthShared]);

  // On web, gate the gesture host's CSS pointer-events on the UI/animation thread so a second
  // swipe or backdrop tap can take over mid-open without waiting for React settle.
  const webHostAnimatedStyle = useAnimatedStyle(() => {
    if (!isWeb) return {};
    if (dockedShared.value) {
      return { pointerEvents: "auto" as const };
    }
    const isInteractive = isMobilePanelOverlayInteractive(motionState.value, panel, position.value);
    return { pointerEvents: isInteractive ? ("auto" as const) : ("none" as const) };
  }, [dockedShared, motionState, panel, position]);

  const overlayAnimatedStyle = useAnimatedStyle(() => {
    if (dockedShared.value) {
      return { opacity: 1, display: "flex" as const, pointerEvents: "box-none" as const };
    }
    const isVisible = isLeft ? position.value < 0 : position.value > 0;
    if (isWeb) {
      return { display: isVisible ? ("flex" as const) : ("none" as const) };
    }
    // Preserve native scroll ranges while hidden. Collapsing layout makes Android
    // spring retained scroll offsets back to zero on touch cancellation or release.
    // Pointer events follow UI-thread motionTarget so a close swipe or tap lands on frame 1
    // of opening and passes through immediately while closing, without waiting for React settle.
    const isInteractive = isMobilePanelOverlayInteractive(motionState.value, panel, position.value);
    return {
      opacity: isVisible ? 1 : 0,
      pointerEvents: isInteractive ? ("box-none" as const) : ("none" as const),
    };
  }, [dockedShared, isLeft, motionState, panel, position]);

  const positionedPanelStyle = isLeft ? styles.leftPanel : styles.rightPanel;
  const backdropStyle = useMemo(
    () => [styles.backdrop, backdropAnimatedStyle],
    [backdropAnimatedStyle],
  );
  const combinedPanelStyle = useMemo(
    () => [
      docked ? styles.dockedPanel : styles.panel,
      !docked && positionedPanelStyle,
      // The right panel fills its frame, which the workspace sizes to its own viewport. A folded
      // iPhone's vertical bar makes that narrower than the window, so a window-wide panel would
      // overflow the frame's leading edge.
      !docked && isLeft && { width },
      panelStyle,
      sidebarAnimatedStyle,
    ],
    [docked, isLeft, panelStyle, positionedPanelStyle, sidebarAnimatedStyle, width],
  );

  return (
    <GestureDetector gesture={closeGesture} touchAction="pan-y">
      {/* Fabric needs an always-mounted native host to attach the close handler while the
          retained panel content is hidden. nativeID keeps that host registered. */}
      <Animated.View
        accessibilityElementsHidden={!isOpen}
        collapsable={false}
        importantForAccessibility={isOpen ? "auto" : "no-hide-descendants"}
        nativeID={`${panel}-gesture-host-${hostId}`}
        pointerEvents={isWeb ? undefined : "box-none"}
        style={[
          docked ? styles.dock : styles.overlay,
          frameStyle,
          docked && !dockVisible && { display: "none" },
          isWeb && webHostAnimatedStyle,
        ]}
      >
        <Animated.View style={[docked ? styles.dockedPanel : styles.overlay, overlayAnimatedStyle]}>
          <Pressable
            accessible={false}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            onPress={showMobileAgent}
            style={[StyleSheet.absoluteFill, docked && { display: "none" }]}
            testID={!docked && overlayOpen ? `${panel}-backdrop` : undefined}
          >
            <Animated.View pointerEvents="none" style={backdropStyle} />
          </Pressable>

          <Animated.View testID={`${panel}-panel`} style={combinedPanelStyle}>
            <WindowChromeRootRegion corners={docked ? inheritedCorners : "both"}>
              {children}
            </WindowChromeRootRegion>
          </Animated.View>
        </Animated.View>
      </Animated.View>
    </GestureDetector>
  );
}

// Reanimated owns only these static native styles and the derived transform.
// Theme values stay inline at call sites, avoiding Unistyles patching the same
// native node after Fabric commits.
const styles = StyleSheet.create({
  dock: { flexShrink: 0, minHeight: 0 },
  dockedPanel: { flex: 1, minHeight: 0, overflow: "hidden" },
  overlay: {
    ...StyleSheet.absoluteFill,
    zIndex: 1,
  },
  backdrop: {
    ...StyleSheet.absoluteFill,
    backgroundColor: "rgba(0, 0, 0, 0.5)",
  },
  panel: {
    position: "absolute",
    top: 0,
    bottom: 0,
    overflow: "hidden",
  },
  leftPanel: {
    left: 0,
  },
  rightPanel: {
    left: 0,
    right: 0,
  },
});
