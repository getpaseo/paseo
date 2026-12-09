import type { ReactNode } from "react";
import { View, type StyleProp, type ViewProps, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { PressHighlight } from "./press-highlight";
import type { PressHighlightProps } from "./press-highlight.types";

type PressTargetProps = Omit<
  PressHighlightProps,
  "style" | "children" | "highlightStyle" | "testID" | "onPointerEnter" | "onPointerLeave"
>;

export interface PressRowProps extends PressTargetProps {
  /** The row: its layout, padding and fill. The press target fills it, padding included. */
  style?: StyleProp<ViewStyle>;
  /** The pressed fill; see `PressHighlight`. Android draws the platform ripple instead. */
  highlightStyle: StyleProp<ViewStyle>;
  /** Added to the press target, such as a focus outline offset. */
  pressTargetStyle?: StyleProp<ViewStyle>;
  /** On the press target: the button that assistive tech and tests press. */
  pressTestID?: string;
  /** On the row. */
  testID?: string;
  /** On the row, so hover holds while the pointer is over a control inside it. */
  onPointerEnter?: ViewProps["onPointerEnter"];
  onPointerLeave?: ViewProps["onPointerLeave"];
  /**
   * The row's content, drawn over the press target. Wrap everything that is not a control in
   * `PressRowPassThrough`, so a press on it reaches the row. A control placed directly takes its
   * own presses.
   */
  children: ReactNode;
}

/**
 * A row that presses as a whole and also holds controls, such as a section header with actions
 * or a settings row with a switch. The press target is a `PressHighlight` laid under the content
 * instead of wrapped around it, so a control is the button's sibling: a button inside a button is
 * invalid markup, and a press on the control would also press the row.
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
  ...pressTargetProps
}: PressRowProps) {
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
      {children}
    </View>
  );
}

export type PressRowPassThroughProps = Omit<ViewProps, "pointerEvents">;

/**
 * Content over a `PressRow`'s press target that lets presses through to it. It is a `View`
 * because Android reads `pointerEvents` only from a view: a `Text` given `pointerEvents: "none"`
 * still takes the touch, and the row under it never sees the press.
 */
export function PressRowPassThrough({ style, ...props }: PressRowPassThroughProps) {
  return <View {...props} style={[style, styles.passThrough]} />;
}

const styles = StyleSheet.create({
  row: {
    position: "relative",
  },
  pressTarget: {
    ...StyleSheet.absoluteFill,
  },
  passThrough: {
    pointerEvents: "none",
  },
});
