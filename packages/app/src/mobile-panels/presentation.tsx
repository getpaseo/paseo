import { useId, useLayoutEffect, useMemo, type ComponentProps, type ReactNode } from "react";
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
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
  panelStyle?: StyleProp<ViewStyle>;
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
  const overlayOpen = useIsMobilePanelActive(panel);
  const inheritedCorners = useWindowChromeCorners();
  const docked = presentation === "dock";
  const isOpen = docked ? dockVisible : overlayOpen;
  const hostId = useId();

  if (docked) {
    // In dock mode the overlay layers never animate via Reanimated. Mounting plain Views keeps
    // the sidebar root out of ReanimatedCommitHook's per-commit ShadowTree cloning on Android;
    // `frameStyle` may still carry an animated width (Explorer sidebar), so keep Animated.View on
    // the outer frame only when `frameStyle` is provided.
    let dockPointerEvents: "auto" | "box-none" | "none" = "box-none";
    if (isWeb) {
      dockPointerEvents = isOpen ? "auto" : "none";
    }
    const content = (
      <View style={styles.dockedPanel}>
        <View pointerEvents={isOpen ? "auto" : "none"} style={[styles.dockedPanel, panelStyle]}>
          <WindowChromeRootRegion corners={inheritedCorners}>{children}</WindowChromeRootRegion>
        </View>
      </View>
    );
    if (frameStyle) {
      return (
        <Animated.View
          accessibilityElementsHidden={!isOpen}
          collapsable={false}
          importantForAccessibility={isOpen ? "auto" : "no-hide-descendants"}
          nativeID={`${panel}-gesture-host-${hostId}`}
          pointerEvents={dockPointerEvents}
          style={[styles.dock, frameStyle, !dockVisible && { display: "none" }]}
        >
          {content}
        </Animated.View>
      );
    }
    return (
      <View
        accessibilityElementsHidden={!isOpen}
        collapsable={false}
        importantForAccessibility={isOpen ? "auto" : "no-hide-descendants"}
        nativeID={`${panel}-gesture-host-${hostId}`}
        pointerEvents={dockPointerEvents}
        style={[styles.dock, !dockVisible && { display: "none" }]}
      >
        {content}
      </View>
    );
  }

  return (
    <MobilePanelOverlayAnimated
      closeGesture={closeGesture}
      panel={panel}
      panelStyle={panelStyle}
      frameStyle={frameStyle}
      isOpen={isOpen}
      hostId={hostId}
    >
      {children}
    </MobilePanelOverlayAnimated>
  );
}

function MobilePanelOverlayAnimated({
  children,
  closeGesture,
  panel,
  panelStyle,
  frameStyle,
  isOpen,
  hostId,
}: {
  children: ReactNode;
  closeGesture: GestureType;
  panel: OverlayPanel;
  panelStyle?: ComponentProps<typeof Animated.View>["style"];
  frameStyle?: ComponentProps<typeof Animated.View>["style"];
  isOpen: boolean;
  hostId: string;
}) {
  const { motionState, position } = useMobilePanelsRuntime();
  const { width: leftPanelWidth } = useLeadingRegionLayout();
  const { width: windowWidth } = useViewportSnapshot();
  const showMobileAgent = usePanelStore((state) => state.showMobileAgent);
  const isLeft = panel === "agent-list";
  const width = isLeft ? leftPanelWidth : windowWidth;

  // Keep width projection in a SharedValue synced in useLayoutEffect so resizes update
  // synchronously before paint without post-paint useEffect mapper tear-down/re-registration.
  const widthShared = useSharedValue(width);
  useLayoutEffect(() => {
    widthShared.value = width;
  }, [width, widthShared]);

  const sidebarAnimatedStyle = useAnimatedStyle(() => {
    const frame = getMobilePanelFrame(position.value, widthShared.value);
    return {
      transform: [{ translateX: isLeft ? frame.leftTranslateX : frame.rightTranslateX }],
    };
  }, [isLeft, position, widthShared]);

  const backdropAnimatedStyle = useAnimatedStyle(() => {
    const frame = getMobilePanelFrame(position.value, widthShared.value);
    return { opacity: isLeft ? frame.leftBackdropOpacity : frame.rightBackdropOpacity };
  }, [isLeft, position, widthShared]);

  // On web, gate the gesture host's CSS pointer-events on the UI/animation thread so a second
  // swipe or backdrop tap can take over mid-open without waiting for React settle.
  const webHostAnimatedStyle = useAnimatedStyle(() => {
    if (!isWeb) return {};
    const isInteractive = isMobilePanelOverlayInteractive(motionState.value, panel, position.value);
    return { pointerEvents: isInteractive ? ("auto" as const) : ("none" as const) };
  }, [motionState, panel, position]);

  const overlayAnimatedStyle = useAnimatedStyle(() => {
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
  }, [isLeft, motionState, panel, position]);

  const positionedPanelStyle = isLeft ? styles.leftPanel : styles.rightPanel;
  const backdropStyle = useMemo(
    () => [styles.backdrop, backdropAnimatedStyle],
    [backdropAnimatedStyle],
  );
  const combinedPanelStyle = useMemo(
    () => [styles.panel, positionedPanelStyle, { width }, panelStyle, sidebarAnimatedStyle],
    [panelStyle, positionedPanelStyle, sidebarAnimatedStyle, width],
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
        style={[styles.overlay, frameStyle, isWeb && webHostAnimatedStyle]}
      >
        <Animated.View style={[styles.overlay, overlayAnimatedStyle]}>
          <Pressable
            accessible={false}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            onPress={showMobileAgent}
            pointerEvents={isOpen ? "auto" : "none"}
            style={StyleSheet.absoluteFill}
            testID={isOpen ? `${panel}-backdrop` : undefined}
          >
            <Animated.View pointerEvents="none" style={backdropStyle} />
          </Pressable>

          <Animated.View
            testID={`${panel}-panel`}
            pointerEvents={isOpen ? "auto" : "none"}
            style={combinedPanelStyle}
          >
            <WindowChromeRootRegion corners="both">{children}</WindowChromeRootRegion>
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
    right: 0,
  },
});
