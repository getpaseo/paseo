import { useMemo, useState } from "react";
import { Animated, Easing, Platform } from "react-native";
import { getMobilePanelFrame } from "./model";
import {
  createPanelPositionSink,
  PANEL_SLIDE_BEZIER,
  PANEL_SLIDE_DURATION_MS,
  resolveNativeOverlayOpacityRange,
  type PanelPosition,
  type PanelProjection,
} from "./position";
import { useMirroredSharedValue } from "./use-mirrored-shared-value";

// Native drives the drawers with React Native's native driver. Reanimated commits its transforms
// through Fabric's ShadowTree and pauses them while React commits, which froze the slide.
// position-driver.web.tsx is the web half: the DOM has no ShadowTree to contend with.

export interface PanelPositionDriver {
  /** Stable, and callable from a worklet through `scheduleOnRN`. */
  apply: (position: PanelPosition) => void;
  value: Animated.Value;
}

export function usePanelPositionDriver(
  initialPosition: number,
  onArrive: (seq: number) => void,
): PanelPositionDriver {
  const [driver] = useState<PanelPositionDriver>(() => {
    const value = new Animated.Value(initialPosition, { useNativeDriver: true });
    const apply = createPanelPositionSink(
      {
        set: (position) => value.setValue(position),
        slide: (to, onFinished) => {
          Animated.timing(value, {
            toValue: to,
            duration: PANEL_SLIDE_DURATION_MS,
            easing: Easing.bezier(...PANEL_SLIDE_BEZIER),
            useNativeDriver: true,
            isInteraction: false,
          }).start(({ finished }) => {
            if (finished) onFinished();
          });
        },
      },
      onArrive,
    );
    return { apply, value };
  });
  return driver;
}

/** The only views that may take `usePanelMotionStyles`. Never give them Reanimated styles. */
export const PanelMotionView = Animated.View;

// `getMobilePanelFrame` is linear between these positions.
const ANCHORS = [-1, 0, 1];
// A hidden overlay turns opaque on the first frame off center, on its own side only.
const EDGE = 0.001;

export function usePanelMotionStyles(
  { value }: PanelPositionDriver,
  { isLeft, width, docked }: PanelProjection,
) {
  const dockedShared = useMirroredSharedValue(docked);
  const styles = useMemo(() => {
    const frames = ANCHORS.map((position) => getMobilePanelFrame(position, width));
    // A docked panel keeps constant interpolations instead of dropping them: a native view that
    // loses its animated style keeps the last value the driver wrote.
    const interpolate = (inputRange: number[], outputRange: number[]) =>
      value.interpolate({ inputRange, outputRange, extrapolate: "clamp" });
    const translateX = frames.map((frame) => {
      if (docked) return 0;
      return isLeft ? frame.leftTranslateX : frame.rightTranslateX;
    });
    const backdropOpacity = frames.map((frame) => {
      if (docked) return 0;
      return isLeft ? frame.leftBackdropOpacity : frame.rightBackdropOpacity;
    });
    // Hidden overlays stay laid out: collapsing them makes Android spring retained scroll offsets
    // back to zero on touch cancellation or release.
    const visibleRange = isLeft ? [-1, -EDGE, 0, 1] : [-1, 0, EDGE, 1];
    const overlayOpacity = resolveNativeOverlayOpacityRange({
      docked,
      isLeft,
      platformOs: Platform.OS,
    });
    return {
      panel: { transform: [{ translateX: interpolate(ANCHORS, translateX) }] },
      backdrop: { opacity: interpolate(ANCHORS, backdropOpacity) },
      overlay: { opacity: interpolate(visibleRange, [...overlayOpacity]) },
    };
  }, [docked, isLeft, value, width]);
  return { ...styles, dockedShared };
}
