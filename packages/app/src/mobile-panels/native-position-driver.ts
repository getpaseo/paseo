import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Animated, Easing, Platform } from "react-native";
import {
  createPanelPositionSink,
  PANEL_SLIDE_BEZIER,
  PANEL_SLIDE_DURATION_MS,
  PANEL_SLIDE_SPRING,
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

export interface NativeDriverOptions {
  useNativeDriver?: boolean;
  os?: typeof Platform.OS;
}

function createAnimatedValue(initial: number, useNativeDriver: boolean): Animated.Value {
  return useNativeDriver
    ? new Animated.Value(initial, { useNativeDriver: true })
    : new Animated.Value(initial);
}

/**
 * Android's native driver replays a timing as 60 values a second and never interpolates between
 * them, so a 120 Hz display shows every position twice. It solves a spring afresh on each vsync.
 */
function createPanelSlide(
  value: Animated.Value,
  to: number,
  { useNativeDriver, os }: Required<NativeDriverOptions>,
): Animated.CompositeAnimation {
  if (os === "android") {
    return Animated.spring(value, {
      ...PANEL_SLIDE_SPRING,
      toValue: to,
      velocity: 0,
      overshootClamping: true,
      useNativeDriver,
      isInteraction: false,
    });
  }
  return Animated.timing(value, {
    toValue: to,
    duration: PANEL_SLIDE_DURATION_MS,
    easing: Easing.bezier(...PANEL_SLIDE_BEZIER),
    useNativeDriver,
    isInteraction: false,
  });
}

export function usePanelPositionDriver(
  initialPosition: number,
  onArrive: (seq: number) => void,
  options?: NativeDriverOptions,
): PanelPositionDriver {
  const useNativeDriver = options?.useNativeDriver ?? true;
  const os = options?.os ?? Platform.OS;
  const [driver] = useState<PanelPositionDriver>(() => {
    const value = createAnimatedValue(initialPosition, useNativeDriver);
    const apply = createPanelPositionSink(
      {
        set: (position) => value.setValue(position),
        slide: (to, onFinished) => {
          createPanelSlide(value, to, { useNativeDriver, os }).start(({ finished }) => {
            if (finished) onFinished();
          });
        },
      },
      onArrive,
      initialPosition,
    );
    return { apply, value };
  });
  return driver;
}

/** The only views that may take `usePanelMotionStyles`. Never give them Reanimated styles. */
export const PanelMotionView = Animated.View;

const ANCHORS = [-1, 0, 1];

export function usePanelMotionStyles(
  { value }: PanelPositionDriver,
  { isLeft, width, docked }: PanelProjection,
  options?: NativeDriverOptions,
) {
  const useNativeDriver = options?.useNativeDriver ?? true;
  const dockedShared = useMirroredSharedValue(docked);
  const [widthValue] = useState(() => createAnimatedValue(width, useNativeDriver));
  const lastWidthRef = useRef(width);

  useLayoutEffect(() => {
    if (lastWidthRef.current !== width) {
      lastWidthRef.current = width;
      widthValue.setValue(width);
    }
  }, [width, widthValue]);

  // Keep one immutable native-driver graph for the lifetime of the overlay host so `dock <-> overlay`
  // and width changes never recreate AnimatedProps nodes or write out-of-band transforms/opacity
  // ahead of Fabric's mounting transaction. Closed overlays rest offscreen via static Fabric layout
  // (`left: -width` / `right: -width` inside `overflow: "hidden"`), so both closed overlays and
  // docked panels sit at translateX = 0 and backdrop opacity = 0 at position = 0.
  const styles = useMemo(() => {
    const progress = value.interpolate({
      inputRange: ANCHORS,
      outputRange: isLeft ? [1, 0, 0] : [0, 0, -1],
      extrapolate: "clamp",
    });
    const backdropOpacity = value.interpolate({
      inputRange: ANCHORS,
      outputRange: isLeft ? [1, 0, 0] : [0, 0, 1],
      extrapolate: "clamp",
    });
    return {
      panel: { transform: [{ translateX: Animated.multiply(progress, widthValue) }] },
      backdrop: { opacity: backdropOpacity },
      overlay: undefined,
    };
  }, [isLeft, value, widthValue]);

  return useMemo(() => ({ ...styles, dockedShared }), [dockedShared, styles]);
}
