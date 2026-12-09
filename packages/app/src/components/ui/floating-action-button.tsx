import { forwardRef, useCallback, useMemo } from "react";
import { Text, type PressableStateCallbackType, type View } from "react-native";
import type { LucideIcon } from "lucide-react-native";
import { StyleSheet } from "react-native-unistyles";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ICON_SIZE } from "@/styles/theme";

import {
  FLOATING_ACTION_BUTTON_SIZE,
  FLOATING_ACTION_BUTTON_INSET,
} from "./floating-action-layout";
export {
  FLOATING_ACTION_BUTTON_CLEARANCE,
  floatingActionsClearance,
} from "./floating-action-layout";

export interface FloatingActionButtonProps {
  icon: LucideIcon;
  /** Names the action for assistive technology. */
  accessibilityLabel: string;
  onPress: () => void;
  label?: string;
  disabled?: boolean;
  bottomInset?: number;
  /** The bottom corner it pins to. */
  placement?: "end" | "start";
  /** `primary` fills it with the accent, for the surface's main action. */
  tone?: "raised" | "primary";
  testID?: string;
}

/**
 * Pins an action to the bottom-right of its nearest positioned ancestor.
 * The surface reserves scroll clearance and uses bottomInset to separate stacked actions.
 */
export const FloatingActionButton = forwardRef<View, FloatingActionButtonProps>(
  function FloatingActionButton(
    {
      icon: Icon,
      accessibilityLabel,
      onPress,
      label,
      disabled = false,
      bottomInset = 0,
      placement = "end",
      tone = "raised",
      testID,
    },
    ref,
  ) {
    const accessibilityState = useMemo(() => ({ disabled }), [disabled]);
    const buttonStyle = useCallback(
      ({ pressed }: PressableStateCallbackType) => [
        styles.button,
        placement === "start" && styles.start,
        tone === "primary" && styles.primary,
        label && styles.labeled,
        pressed && (tone === "primary" ? styles.primaryPressed : styles.pressed),
        disabled && styles.disabled,
        { bottom: FLOATING_ACTION_BUTTON_INSET + bottomInset },
      ],
      [bottomInset, disabled, label, placement, tone],
    );
    return (
      <PressHighlight
        ref={ref}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={accessibilityState}
        disabled={disabled}
        onPress={onPress}
        style={buttonStyle}
        testID={testID}
      >
        <Icon
          size={ICON_SIZE.lg}
          color={tone === "primary" ? styles.primaryGlyph.color : styles.glyph.color}
        />
        {label ? (
          <Text style={tone === "primary" ? styles.primaryLabel : styles.label}>{label}</Text>
        ) : null}
      </PressHighlight>
    );
  },
);

const styles = StyleSheet.create((theme) => ({
  button: {
    position: "absolute",
    right: FLOATING_ACTION_BUTTON_INSET,
    bottom: FLOATING_ACTION_BUTTON_INSET,
    width: FLOATING_ACTION_BUTTON_SIZE,
    height: FLOATING_ACTION_BUTTON_SIZE,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface3,
    ...theme.shadow.md,
  },
  labeled: {
    width: "auto",
    minWidth: FLOATING_ACTION_BUTTON_SIZE,
    paddingHorizontal: theme.spacing[4],
    flexDirection: "row",
    gap: theme.spacing[2],
  },
  start: {
    right: undefined,
    left: FLOATING_ACTION_BUTTON_INSET,
  },
  primary: {
    backgroundColor: theme.colors.accent,
  },
  primaryPressed: {
    backgroundColor: theme.colors.accentBright,
  },
  label: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  primaryLabel: { color: theme.colors.accentForeground, fontSize: theme.fontSize.base },
  disabled: { opacity: theme.opacity[50] },
  pressed: {
    backgroundColor: theme.colors.surface2,
  },
  glyph: {
    color: theme.colors.foreground,
  },
  primaryGlyph: {
    color: theme.colors.accentForeground,
  },
}));
