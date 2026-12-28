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
import { extraMutedIconColorMapping } from "@/components/ui/icon-button-chrome";
import { SPACING } from "@/styles/theme";

/** How far a trigger's highlight reaches past its label on each side. */
export const TOOLBAR_LABEL_TRIGGER_INSET = SPACING[1];

export type ToolbarLabelTriggerState = PressableStateCallbackType & {
  hovered?: boolean;
  open?: boolean;
};

export function isToolbarLabelTriggerHighlighted(state: ToolbarLabelTriggerState): boolean {
  return Boolean(state.hovered) || state.pressed || Boolean(state.open);
}

export function toolbarLabelTriggerStyle(state: ToolbarLabelTriggerState): StyleProp<ViewStyle> {
  return [
    toolbarLabelTriggerFrameStyle(),
    isToolbarLabelTriggerHighlighted(state) ? styles.highlighted : null,
  ];
}

/** Shared spacing for interactive triggers and visually aligned passive context. */
export function toolbarLabelTriggerFrameStyle(): StyleProp<ViewStyle> {
  return styles.trigger;
}

export function toolbarLabelTriggerTextStyle(highlighted: boolean): StyleProp<TextStyle> {
  return [styles.label, highlighted ? styles.labelHighlighted : null];
}

/** Fixed geometry for the chevron beside a label. Text yields space; the chevron never does. */
export function ToolbarLabelTriggerIcon({ children }: { children: ReactNode }) {
  return <View style={styles.icon}>{children}</View>;
}

interface ToolbarLabelSelectTriggerProps extends Omit<PressableProps, "children" | "style"> {
  label: string;
  open?: boolean;
  /** `title` names the surface the trigger sits on, so it reads as its heading. */
  variant?: "label" | "title";
}

const ThemedChevronDown = withUnistyles(ChevronDown);

/** The shared current/base branch geometry. Disabled keeps the frame but has no interaction. */
export const ToolbarLabelSelectTrigger = forwardRef<View, ToolbarLabelSelectTriggerProps>(
  function ToolbarLabelSelectTrigger({ label, open = false, variant = "label", ...props }, ref) {
    const triggerStyle = useCallback(
      (state: ToolbarLabelTriggerState) => [
        toolbarLabelTriggerStyle({ ...state, open }),
        variant === "title" ? styles.titleTrigger : null,
      ],
      [open, variant],
    );
    return (
      <Pressable {...props} ref={ref} style={triggerStyle}>
        {(state) => {
          const highlighted = isToolbarLabelTriggerHighlighted({ ...state, open });
          return (
            <>
              <Text
                style={
                  variant === "title" ? styles.title : toolbarLabelTriggerTextStyle(highlighted)
                }
                numberOfLines={1}
              >
                {label}
              </Text>
              <ToolbarLabelTriggerIcon>
                <ThemedChevronDown size={12} uniProps={extraMutedIconColorMapping} />
              </ToolbarLabelTriggerIcon>
            </>
          );
        }}
      </Pressable>
    );
  },
);

const styles = StyleSheet.create((theme) => ({
  trigger: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    minWidth: 0,
    paddingVertical: theme.spacing[1],
    paddingHorizontal: TOOLBAR_LABEL_TRIGGER_INSET,
    borderRadius: theme.borderRadius.md,
    flexShrink: 1,
  },
  // The line under a title sits close to it, so its frame adds no height.
  titleTrigger: {
    paddingVertical: 0,
  },
  highlighted: {
    backgroundColor: theme.colors.interactionHighlight,
  },
  label: {
    minWidth: 0,
    flexShrink: 1,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    fontWeight: theme.fontWeight.normal,
  },
  labelHighlighted: {
    color: theme.colors.foreground,
  },
  title: {
    minWidth: 0,
    flexShrink: 1,
    fontSize: theme.fontSize.base,
    // The line of a header button's label, so a title beside one shares its baseline.
    lineHeight: theme.fontSize.base * 1.5,
    color: theme.colors.foreground,
    fontWeight: theme.fontWeight.normal,
  },
  icon: {
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
    // Optical: a chevron paints short of its box, so its ink ends where a label's would.
    marginRight: -2,
  },
}));
