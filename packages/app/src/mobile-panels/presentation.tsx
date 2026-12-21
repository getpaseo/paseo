import { useId, useLayoutEffect, useMemo, type ReactNode } from "react";
import { Pressable, StyleSheet, type StyleProp, type ViewStyle } from "react-native";
import { GestureDetector, type GestureType } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { isWeb } from "@/constants/platform";
import { useLeadingRegionLayout } from "@/shell-layout/provider";
import { useViewportSnapshot } from "@/shell-layout/viewport-context";
import { useWindowChromeCorners, WindowChromeRootRegion } from "@/utils/desktop-window";
import { usePanelStore, type MobilePanelView } from "@/stores/panel-store";
import { isMobilePanelOverlayInteractive } from "./model";
import { PanelMotionView, usePanelMotionStyles } from "./position-driver";
import { useIsMobilePanelActive, useMobilePanelsRuntime } from "./provider";

type OverlayPanel = Exclude<MobilePanelView, "agent">;

interface MobilePanelOverlayProps {
  children: ReactNode;
  closeGesture: GestureType;
  panel: OverlayPanel;
  presentation?: "overlay" | "dock";
  dockVisible?: boolean;
  panelStyle?: StyleProp<ViewStyle>;
}

export function MobilePanelOverlay({
  children,
  closeGesture,
  panel,
  panelStyle,
  presentation = "overlay",
  dockVisible = false,
}: MobilePanelOverlayProps) {
  const { motionState, positionDriver } = useMobilePanelsRuntime();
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

  // Pointer ownership follows the UI-thread motionTarget, so a close swipe or tap lands as soon as
  // a panel starts opening and passes through as soon as it starts closing, without waiting for
  // React settle. It lives on nodes apart from the motion views, which belong to the driver.
  const dockedShared = useSharedValue(docked);
  useLayoutEffect(() => {
    dockedShared.value = docked;
  }, [docked, dockedShared]);

  const motionStyles = usePanelMotionStyles(positionDriver, {
    isLeft,
    width,
    docked,
    dockedShared,
  });

  // Web gates the gesture host's CSS pointer-events; native gates the overlay inside it.
  const webHostAnimatedStyle = useAnimatedStyle(() => {
    if (!isWeb) return {};
    const isInteractive =
      dockedShared.value || isMobilePanelOverlayInteractive(motionState.value, panel);
    return { pointerEvents: isInteractive ? ("auto" as const) : ("none" as const) };
  }, [dockedShared, motionState, panel]);

  const overlayAnimatedStyle = useAnimatedStyle(() => {
    if (isWeb) return {};
    const isInteractive =
      dockedShared.value || isMobilePanelOverlayInteractive(motionState.value, panel);
    return { pointerEvents: isInteractive ? ("box-none" as const) : ("none" as const) };
  }, [dockedShared, motionState, panel]);

  const fillStyle = docked ? styles.dockedPanel : styles.overlay;
  const positionedPanelStyle = isLeft ? styles.leftPanel : styles.rightPanel;
  const visibilityStyle = useMemo(
    () => [fillStyle, motionStyles.overlay],
    [fillStyle, motionStyles.overlay],
  );
  const backdropStyle = useMemo(
    () => [styles.backdrop, motionStyles.backdrop],
    [motionStyles.backdrop],
  );
  const combinedPanelStyle = useMemo(
    () => [
      docked ? styles.dockedPanel : styles.panel,
      !docked && positionedPanelStyle,
      !docked && { width },
      panelStyle,
      motionStyles.panel,
    ],
    [docked, motionStyles.panel, panelStyle, positionedPanelStyle, width],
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
          docked && !dockVisible && { display: "none" },
          isWeb && webHostAnimatedStyle,
        ]}
      >
        <Animated.View style={[fillStyle, overlayAnimatedStyle]}>
          {/* Web's box-none would hand children `auto`, overriding the host's `none`. */}
          <PanelMotionView pointerEvents={isWeb ? undefined : "box-none"} style={visibilityStyle}>
            <Pressable
              accessible={false}
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              onPress={showMobileAgent}
              style={[StyleSheet.absoluteFill, docked && { display: "none" }]}
              testID={!docked && overlayOpen ? `${panel}-backdrop` : undefined}
            >
              <PanelMotionView pointerEvents="none" style={backdropStyle} />
            </Pressable>

            <PanelMotionView testID={`${panel}-panel`} style={combinedPanelStyle}>
              <WindowChromeRootRegion corners={docked ? inheritedCorners : "both"}>
                {children}
              </WindowChromeRootRegion>
            </PanelMotionView>
          </PanelMotionView>
        </Animated.View>
      </Animated.View>
    </GestureDetector>
  );
}

// Animated nodes take only these static native styles beside their animated ones.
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
