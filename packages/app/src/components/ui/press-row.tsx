import type { ReactNode, Ref } from "react";
import { View, type StyleProp, type ViewProps, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { PressHighlight } from "./press-highlight";
import type { PressHighlightProps } from "./press-highlight.types";

type PressTargetProps = Omit<
  PressHighlightProps,
  | "style"
  | "children"
  | "highlightStyle"
  | "testID"
  | "onPointerEnter"
  | "onPointerLeave"
  | "onPointerMove"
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
  /** The row's view, for measuring it. */
  ref?: Ref<View>;
  /** On the row, so hover holds while the pointer is over an action. */
  onPointerEnter?: ViewProps["onPointerEnter"];
  onPointerLeave?: ViewProps["onPointerLeave"];
  /** On the row, for the pointer over anything that is the row's child to React. */
  onPointerMove?: ViewProps["onPointerMove"];
  /** On the row: focus entering or leaving the press target or an action. */
  onFocusWithin?: ViewProps["onFocus"];
  onBlurWithin?: ViewProps["onBlur"];
  /** Drawn over the pressed fill, such as a selection mark. Positioned against the row. */
  decoration?: ReactNode;
  /** The row's content, at its start. A press anywhere on it presses the row. */
  children: ReactNode;
  /** Lays out the view that holds the content, as one item of the row. */
  contentStyle?: StyleProp<ViewStyle>;
  /** Controls after the content. Each takes its own presses. */
  actions?: ReactNode;
  /** Passive content after the actions, such as a chevron. A press on it presses the row. */
  trailing?: ReactNode;
  /**
   * Lays out the view that holds `trailing`. That view is one item of the row, so a percentage
   * inside `trailing` resolves against it, not the row; size the group against the row here.
   */
  trailingStyle?: StyleProp<ViewStyle>;
}

/**
 * A row that presses as a whole and can also hold controls, such as a section header with actions
 * or a settings row with a switch. The press target is a `PressHighlight` laid under the content
 * instead of wrapped around it, so an action is the button's sibling: a button inside a button is
 * invalid markup, and a press on the action would also press the row.
 *
 * Content and trailing sit in views that let every press through to the target, whatever they
 * hold. Android reads `pointerEvents` only from a view, so a `Text` given `pointerEvents: "none"`
 * would still take the touch; a view around it lets the press through on every platform. Only
 * what goes in `actions` takes its own presses.
 */
export function PressRow({
  ref,
  style,
  highlightStyle,
  pressTargetStyle,
  pressTestID,
  testID,
  onPointerEnter,
  onPointerLeave,
  onPointerMove,
  onFocusWithin,
  onBlurWithin,
  decoration,
  children,
  contentStyle,
  actions,
  trailing,
  trailingStyle,
  ...pressTargetProps
}: PressRowProps) {
  return (
    <View
      ref={ref}
      style={[styles.row, style]}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onPointerMove={onPointerMove}
      onFocus={onFocusWithin}
      onBlur={onBlurWithin}
      testID={testID}
    >
      <PressHighlight
        {...pressTargetProps}
        style={[styles.pressTarget, pressTargetStyle]}
        highlightStyle={highlightStyle}
        testID={pressTestID}
      />
      {decoration}
      <View style={[styles.content, contentStyle, styles.passThrough]}>{children}</View>
      {actions}
      {trailing ? <View style={[trailingStyle, styles.passThrough]}>{trailing}</View> : null}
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
  passThrough: {
    pointerEvents: "none",
  },
});
