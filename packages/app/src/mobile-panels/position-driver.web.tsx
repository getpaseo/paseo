import { useLayoutEffect, useState } from "react";
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { getMobilePanelFrame } from "./model";
import {
  createPanelPositionSink,
  PANEL_SLIDE_BEZIER,
  PANEL_SLIDE_DURATION_MS,
  type PanelPosition,
  type PanelProjection,
} from "./position";

export interface PanelPositionDriver {
  apply: (position: PanelPosition) => void;
  value: SharedValue<number>;
}

export function usePanelPositionDriver(
  initialPosition: number,
  onArrive: (seq: number) => void,
): PanelPositionDriver {
  const value = useSharedValue(initialPosition);
  const [driver] = useState<PanelPositionDriver>(() => ({
    value,
    apply: createPanelPositionSink(
      {
        set: (position) => {
          value.value = position;
        },
        slide: (to, onFinished) => {
          value.value = withTiming(
            to,
            {
              duration: PANEL_SLIDE_DURATION_MS,
              easing: Easing.bezier(...PANEL_SLIDE_BEZIER),
            },
            (finished) => {
              "worklet";
              if (finished) scheduleOnRN(onFinished);
            },
          );
        },
      },
      onArrive,
    ),
  }));
  return driver;
}

/** The only views that may take `usePanelMotionStyles`. */
export const PanelMotionView = Animated.View;

export function usePanelMotionStyles(
  { value }: PanelPositionDriver,
  { isLeft, width, dockedShared }: PanelProjection,
) {
  // Width is mirrored in a layout effect, as the caller mirrors docking, so resizes update before
  // paint without tearing down and re-registering the style mappers.
  const widthShared = useSharedValue(width);
  useLayoutEffect(() => {
    widthShared.value = width;
  }, [width, widthShared]);

  const panel = useAnimatedStyle(() => {
    if (dockedShared.value) return { transform: [{ translateX: 0 }] };
    const frame = getMobilePanelFrame(value.value, widthShared.value);
    return {
      transform: [{ translateX: isLeft ? frame.leftTranslateX : frame.rightTranslateX }],
    };
  }, [dockedShared, isLeft, value, widthShared]);

  const backdrop = useAnimatedStyle(() => {
    if (dockedShared.value) return { opacity: 0 };
    const frame = getMobilePanelFrame(value.value, widthShared.value);
    return { opacity: isLeft ? frame.leftBackdropOpacity : frame.rightBackdropOpacity };
  }, [dockedShared, isLeft, value, widthShared]);

  const overlay = useAnimatedStyle(() => {
    const isVisible = dockedShared.value || (isLeft ? value.value < 0 : value.value > 0);
    return { display: isVisible ? ("flex" as const) : ("none" as const) };
  }, [dockedShared, isLeft, value]);

  return { panel, backdrop, overlay };
}
