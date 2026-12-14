import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { PressHighlight } from "./press-highlight";
import type { PressRowProps } from "./press-row";

export type { PressRowProps } from "./press-row";

/**
 * GPUI reads a view that ignores pointer events as part of the drag region around it, so the
 * shared row's pass-through content turned the press into a window drag inside a title bar. Here the
 * content and trailing views take the press and forward it to the row's `onPress`.
 */
export function PressRow({
  style,
  highlightStyle,
  pressTargetStyle,
  pressTestID,
  testID,
  onPointerEnter,
  onPointerLeave,
  children,
  contentStyle,
  actions,
  trailing,
  trailingStyle,
  ...pressTargetProps
}: PressRowProps) {
  const { onPress, onLongPress, disabled } = pressTargetProps;
  return (
    <View
      style={[styles.row, style]}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      testID={testID}
    >
      <PressHighlight
        {...pressTargetProps}
        style={[styles.pressTarget, pressTargetStyle]}
        highlightStyle={highlightStyle}
        testID={pressTestID}
      />
      <PressHighlight
        onPress={onPress}
        onLongPress={onLongPress}
        disabled={disabled}
        accessible={false}
        style={[styles.content, contentStyle]}
      >
        {children}
      </PressHighlight>
      {actions}
      {trailing ? (
        <PressHighlight
          onPress={onPress}
          onLongPress={onLongPress}
          disabled={disabled}
          accessible={false}
          style={trailingStyle}
        >
          {trailing}
        </PressHighlight>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    position: "relative",
  },
  pressTarget: {
    ...StyleSheet.absoluteFill,
  },
  content: {
    flexDirection: "row",
  },
});
