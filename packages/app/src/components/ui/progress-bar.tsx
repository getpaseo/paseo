import { useMemo } from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";

/** A thin determinate progress bar. `percent` is clamped to 0–100. */
export function ProgressBar({
  percent,
  style,
  testID,
}: {
  percent: number;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}) {
  const clamped = Math.max(0, Math.min(100, percent));
  const trackStyle = useMemo(() => [styles.track, style], [style]);
  const fillStyle = useMemo(() => [styles.fill, { width: `${clamped}%` as const }], [clamped]);
  return (
    <View
      style={trackStyle}
      accessibilityRole="progressbar"
      // react-native-web renders the aria props and drops `accessibilityValue`.
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={clamped}
      testID={testID}
    >
      <View testID={testID ? `${testID}-fill` : undefined} style={fillStyle} />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  track: {
    height: 4,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface3,
    overflow: "hidden",
  },
  fill: {
    height: "100%",
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accent,
  },
}));
