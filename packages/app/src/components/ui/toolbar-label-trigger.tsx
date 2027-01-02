import { forwardRef, useCallback, type ReactNode } from "react";
import {
  Pressable,
  Text,
  View,
  type PressableProps,
  type PressableStateCallbackType,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  controlIconSize,
  HEADER_CONTROL_HEIGHT,
  TOOLBAR_LABEL_PADDING,
} from "@/components/ui/control-geometry";
import { extraMutedIconColorMapping } from "@/components/ui/icon-button-chrome";
import { SPACING } from "@/styles/theme";

/**
 * What a trigger that ends its row keeps after its content. The content sits on the pane's
 * trailing rail, which is closer to the edge than the leading one, so less highlight fits past it.
 */
export const TOOLBAR_LABEL_TRIGGER_END_PADDING = SPACING[1];

/** The chevron beside a label of `fontSize.base`, as in every other labelled trigger. */
const CHEVRON_SIZE = controlIconSize.md;

export type ToolbarLabelTriggerState = PressableStateCallbackType & {
  hovered?: boolean;
  open?: boolean;
  disabled?: boolean;
  /** The trigger is the last thing in its row. */
  endsRow?: boolean;
};

export function isToolbarLabelTriggerHighlighted(state: ToolbarLabelTriggerState): boolean {
  if (state.disabled) return false;
  return Boolean(state.hovered) || state.pressed || Boolean(state.open);
}

export function toolbarLabelTriggerStyle(state: ToolbarLabelTriggerState): StyleProp<ViewStyle> {
  return [
    toolbarLabelTriggerFrameStyle(state),
    isToolbarLabelTriggerHighlighted(state) ? styles.highlighted : null,
  ];
}

/** Shared spacing for interactive triggers and visually aligned passive context. */
export function toolbarLabelTriggerFrameStyle({
  endsRow = false,
}: { endsRow?: boolean } = {}): StyleProp<ViewStyle> {
  return endsRow ? [styles.trigger, styles.endsRow] : styles.trigger;
}

export function toolbarLabelTriggerTextStyle(highlighted: boolean): StyleProp<TextStyle> {
  return [styles.label, highlighted ? styles.labelHighlighted : null];
}

/** Fixed geometry for the chevron beside a label. Text yields space; the chevron never does. */
interface ToolbarLabelTriggerProps extends Omit<PressableProps, "children" | "style"> {
  children: ReactNode | ((highlighted: boolean) => ReactNode);
  /** Keeps the highlight while the surface this trigger opened is showing. */
  open?: boolean;
  /** The trigger is the last thing in its row, so its content sits on the trailing rail. */
  endsRow?: boolean;
  style?: StyleProp<ViewStyle>;
}

/**
 * The text control of a toolbar row: its content sits on the row's rail, and its highlight grows
 * outward from there. Every one is as tall as the framed control a row may hold beside it.
 */
export const ToolbarLabelTrigger = forwardRef<View, ToolbarLabelTriggerProps>(
  function ToolbarLabelTrigger({ children, open = false, endsRow = false, style, ...props }, ref) {
    const isDisabled = Boolean(props.disabled);
    const triggerStyle = useCallback(
      (state: ToolbarLabelTriggerState) => [
        toolbarLabelTriggerStyle({ ...state, open, endsRow, disabled: isDisabled }),
        style,
      ],
      [open, endsRow, isDisabled, style],
    );
    return (
      <Pressable {...props} ref={ref} style={triggerStyle}>
        {typeof children === "function"
          ? (state) =>
              children(isToolbarLabelTriggerHighlighted({ ...state, open, disabled: isDisabled }))
          : children}
      </Pressable>
    );
  },
);

const ThemedChevronDown = withUnistyles(ChevronDown);

/**
 * What a trigger that opens a list of choices shows: the current choice and a chevron. Shared by
 * every pressable that is such a trigger, whichever component owns its press.
 */
export function ToolbarLabelSelectContent({
  label,
  highlighted,
}: {
  label: string;
  highlighted: boolean;
}) {
  return (
    <>
      <Text style={toolbarLabelTriggerTextStyle(highlighted)} numberOfLines={1}>
        {label}
      </Text>
      <View style={styles.icon}>
        <ThemedChevronDown size={CHEVRON_SIZE} uniProps={extraMutedIconColorMapping} />
      </View>
    </>
  );
}

interface ToolbarLabelSelectTriggerProps extends Omit<PressableProps, "children" | "style"> {
  label: string;
  open?: boolean;
  endsRow?: boolean;
  /** `title` names the surface the trigger sits on, so it rests at the colour of a heading. */
  variant?: "label" | "title";
}

/** The shared current/base branch geometry. Disabled keeps the frame but has no interaction. */
export const ToolbarLabelSelectTrigger = forwardRef<View, ToolbarLabelSelectTriggerProps>(
  function ToolbarLabelSelectTrigger({ label, variant = "label", ...props }, ref) {
    return (
      <ToolbarLabelTrigger {...props} ref={ref}>
        {(highlighted) => (
          <ToolbarLabelSelectContent
            label={label}
            highlighted={highlighted || variant === "title"}
          />
        )}
      </ToolbarLabelTrigger>
    );
  },
);

/** How far a chevron's ink stops short of each side of its box. */
const CHEVRON_INK_INSET = 3;

const styles = StyleSheet.create((theme) => ({
  trigger: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    minWidth: 0,
    minHeight: HEADER_CONTROL_HEIGHT,
    paddingHorizontal: TOOLBAR_LABEL_PADDING,
    borderRadius: theme.borderRadius.md,
    flexShrink: 1,
  },
  endsRow: {
    paddingRight: TOOLBAR_LABEL_TRIGGER_END_PADDING,
  },
  highlighted: {
    backgroundColor: theme.colors.interactionHighlight,
  },
  // A control's label is the size of the rest of the UI's text. Colour sets it apart from a title.
  label: {
    minWidth: 0,
    flexShrink: 1,
    fontSize: theme.fontSize.base,
    // The line of a header button's label, so a label beside one shares its baseline.
    lineHeight: theme.fontSize.base * 1.5,
    color: theme.colors.foregroundMuted,
    fontWeight: theme.fontWeight.normal,
  },
  labelHighlighted: {
    color: theme.colors.foreground,
  },
  icon: {
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
    // Optical: a chevron paints short of its box, so its ink ends where a label's would.
    marginRight: -CHEVRON_INK_INSET,
  },
}));
