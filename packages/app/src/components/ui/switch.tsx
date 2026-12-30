import { useCallback, useMemo } from "react";
import {
  Pressable,
  View,
  type GestureResponderEvent,
  type PressableStateCallbackType,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import Animated, {
  Easing,
  interpolateColor,
  useAnimatedStyle,
  useDerivedValue,
  withTiming,
} from "react-native-reanimated";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  CONTROL_FOCUS_RING_OFFSET,
  CONTROL_FOCUS_RING_WIDTH,
  switchGeometryForLayout,
  type SwitchGeometry,
} from "@/components/ui/control-geometry";
import { useContainedControlSize } from "@/components/ui/control-size";
import { useIsCompactFormFactor } from "@/constants/layout";
import type { Theme } from "@/styles/theme";
import { useCheckboxSpaceKey } from "./checkbox";

interface SwitchProps {
  /**
   * `null` when there is no value to show: while it loads from a host, or in a list row that has
   * nothing to switch. The switch's space stays reserved and empty, so nothing beside it moves.
   */
  value: boolean | null;
  onValueChange?: (value: boolean) => void;
  disabled?: boolean;
  accessibilityLabel?: string;
  testID?: string;
  style?: StyleProp<ViewStyle>;
}

const TIMING = { duration: 180, easing: Easing.inOut(Easing.ease) };
const SWITCH_TRACK_DATASET = { switchTrack: "true" };

interface SwitchTrackProps {
  value: boolean;
  hovered?: boolean;
  geometry: SwitchGeometry;
  trackOffColor: string;
  trackOffHoverColor: string;
  trackOnColor: string;
  trackOnHoverColor: string;
  thumbOffColor: string;
  thumbOnColor: string;
}

function SwitchTrack({
  value,
  hovered = false,
  geometry,
  trackOffColor,
  trackOffHoverColor,
  trackOnColor,
  trackOnHoverColor,
  thumbOffColor,
  thumbOnColor,
}: SwitchTrackProps) {
  const progress = useDerivedValue(() => withTiming(value ? 1 : 0, TIMING));
  const resolvedTrackOffColor = hovered ? trackOffHoverColor : trackOffColor;
  const resolvedTrackOnColor = hovered ? trackOnHoverColor : trackOnColor;

  const trackAnimatedStyle = useAnimatedStyle(
    () => ({
      backgroundColor: interpolateColor(
        progress.value,
        [0, 1],
        [resolvedTrackOffColor, resolvedTrackOnColor],
      ),
    }),
    [resolvedTrackOffColor, resolvedTrackOnColor],
  );

  const { thumbTravel } = geometry;
  const thumbAnimatedStyle = useAnimatedStyle(
    () => ({
      backgroundColor: interpolateColor(progress.value, [0, 1], [thumbOffColor, thumbOnColor]),
      transform: [{ translateX: progress.value * thumbTravel }],
    }),
    [thumbOffColor, thumbOnColor, thumbTravel],
  );

  const trackSize = useMemo(
    () => ({
      width: geometry.trackWidth,
      height: geometry.trackHeight,
      borderRadius: geometry.trackHeight / 2,
      padding: (geometry.trackHeight - geometry.thumbSize) / 2,
    }),
    [geometry],
  );
  const thumbSize = useMemo(
    () => ({
      width: geometry.thumbSize,
      height: geometry.thumbSize,
      borderRadius: geometry.thumbSize / 2,
    }),
    [geometry],
  );
  const trackStyle = useMemo(
    () => [styles.switchTrack, trackSize, trackAnimatedStyle],
    [trackSize, trackAnimatedStyle],
  );
  const thumbStyle = useMemo(
    () => [thumbSize, styles.thumb, thumbAnimatedStyle],
    [thumbSize, thumbAnimatedStyle],
  );

  return (
    <Animated.View dataSet={SWITCH_TRACK_DATASET} style={trackStyle}>
      <Animated.View style={thumbStyle} />
    </Animated.View>
  );
}

const ThemedSwitchTrack = withUnistyles(SwitchTrack, (theme: Theme) => ({
  trackOffColor: theme.colors.surface3,
  trackOffHoverColor: theme.colors.surface4,
  trackOnColor: theme.colors.accent,
  trackOnHoverColor: theme.colors.accentHover,
  thumbOffColor: theme.colors.palette.white,
  thumbOnColor: theme.colors.accentForeground,
}));

function useSwitchGeometry(): SwitchGeometry {
  const size = useContainedControlSize() ?? "md";
  const isCompact = useIsCompactFormFactor();
  return useMemo(() => switchGeometryForLayout(size, isCompact), [size, isCompact]);
}

/** A switch's look on a row that is itself the control, such as a menu item that toggles. */
export function SwitchIndicator({ value }: { value: boolean }) {
  return <ThemedSwitchTrack value={value} geometry={useSwitchGeometry()} />;
}

export function Switch({
  value,
  onValueChange,
  disabled = false,
  accessibilityLabel,
  testID,
  style,
}: SwitchProps) {
  const toggle = useCallback(() => {
    if (disabled || value === null) return;
    onValueChange?.(!value);
  }, [disabled, onValueChange, value]);
  const handlePress = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation();
      toggle();
    },
    [toggle],
  );
  const spaceKeyProps = useCheckboxSpaceKey(toggle, disabled || value === null);

  const geometry = useSwitchGeometry();

  const accessibilityState = useMemo(
    () => ({ checked: value === true, disabled }),
    [value, disabled],
  );
  const pressableStyle = useCallback(
    ({ focused }: PressableStateCallbackType & { focused?: boolean }) => [
      styles.switchControl,
      // The press area is a full control tall and grows out of the track; the layout only sees
      // the track.
      {
        minHeight: geometry.hitHeight,
        marginVertical: (geometry.trackHeight - geometry.hitHeight) / 2,
      },
      disabled ? styles.disabled : null,
      style,
      focused && !disabled ? styles.focused : null,
    ],
    [disabled, geometry.hitHeight, geometry.trackHeight, style],
  );
  const unknownStyle = useMemo(
    () => [{ width: geometry.trackWidth, minHeight: geometry.trackHeight }, style],
    [geometry.trackWidth, geometry.trackHeight, style],
  );

  const renderTrack = useCallback(
    ({ hovered = false, pressed }: PressableStateCallbackType & { hovered?: boolean }) => (
      <View style={!disabled && pressed ? styles.pressed : undefined}>
        <ThemedSwitchTrack
          value={value === true}
          hovered={!disabled && hovered}
          geometry={geometry}
        />
      </View>
    ),
    [disabled, geometry, value],
  );

  if (value === null) return <View style={unknownStyle} testID={testID} />;

  return (
    <Pressable
      onPress={handlePress}
      disabled={disabled}
      hitSlop={8}
      accessibilityRole="switch"
      accessibilityState={accessibilityState}
      accessibilityLabel={accessibilityLabel}
      aria-checked={value}
      testID={testID}
      style={pressableStyle}
      {...spaceKeyProps}
    >
      {renderTrack}
    </Pressable>
  );
}

const styles = StyleSheet.create((theme) => {
  return {
    switchControl: {
      justifyContent: "center",
      borderRadius: theme.borderRadius.full,
    },
    focused: {
      outlineColor: theme.colors.accent,
      outlineOffset: CONTROL_FOCUS_RING_OFFSET,
      outlineStyle: "solid",
      outlineWidth: CONTROL_FOCUS_RING_WIDTH,
    },
    switchTrack: {
      justifyContent: "center",
    },
    thumb: {
      shadowColor: "rgba(0, 0, 0, 0.25)",
      shadowOffset: { width: 0, height: 1 },
      shadowRadius: 2,
      shadowOpacity: 1,
      elevation: 2,
    },
    pressed: {
      opacity: 0.85,
    },
    disabled: {
      opacity: theme.opacity[50],
    },
  };
});
