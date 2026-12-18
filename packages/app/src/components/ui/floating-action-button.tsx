import { forwardRef, useCallback, useMemo, type ReactNode } from "react";
import {
  Text,
  View,
  type PressableStateCallbackType,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import type { LucideIcon } from "lucide-react-native";
import { StyleSheet } from "react-native-unistyles";
import { PressHighlight } from "@/components/ui/press-highlight";
import { iconButtonChromeGlyphSize } from "@/components/ui/icon-button-chrome";
import { useIsCompactFormFactor } from "@/constants/layout";
import { FILLED_FOCUS_RING_DATASET } from "@/styles/focus-ring";
import {
  FLOATING_CAPSULE_END_INSET,
  FLOATING_CONTROL_SIZE,
  FLOATING_GAP,
  FLOATING_RAIL,
  floatingChrome,
} from "./floating-control";

export { FLOATING_ACTION_BUTTON_CLEARANCE, floatingActionsClearance } from "./floating-control";

export interface FloatingButtonProps {
  icon: LucideIcon;
  /** Names the action for assistive technology. */
  accessibilityLabel: string;
  onPress: () => void;
  label?: string;
  disabled?: boolean;
  /** `primary` fills it with the accent, for the surface's main action. */
  tone?: "raised" | "primary";
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/** A round button in floating chrome, laid out by its parent, such as a floating bar's row. */
export const FloatingButton = forwardRef<View, FloatingButtonProps>(function FloatingButton(
  {
    icon: Icon,
    accessibilityLabel,
    onPress,
    label,
    disabled = false,
    tone = "raised",
    style,
    testID,
  },
  ref,
) {
  const isCompact = useIsCompactFormFactor();
  const accessibilityState = useMemo(() => ({ disabled }), [disabled]);
  const buttonStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.button,
      tone === "primary" && styles.primary,
      label && styles.labeled,
      pressed && (tone === "primary" ? styles.primaryPressed : styles.pressed),
      disabled && styles.disabled,
      style,
    ],
    [disabled, label, style, tone],
  );
  return (
    <PressHighlight
      ref={ref}
      dataSet={tone === "primary" ? FILLED_FOCUS_RING_DATASET : undefined}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={accessibilityState}
      disabled={disabled}
      onPress={onPress}
      style={buttonStyle}
      testID={testID}
    >
      <Icon
        size={iconButtonChromeGlyphSize("floating", isCompact)}
        color={tone === "primary" ? styles.primaryGlyph.color : styles.glyph.color}
      />
      {label ? (
        <Text style={tone === "primary" ? styles.primaryLabel : styles.label}>{label}</Text>
      ) : null}
    </PressHighlight>
  );
});

export interface FloatingActionButtonProps extends Omit<FloatingButtonProps, "style" | "tone"> {
  /** Space below the floating gap, such as the safe area or the actions stacked beneath it. */
  bottomInset?: number;
}

/**
 * Pins a floating button to the bottom-right of its nearest positioned ancestor.
 * The surface reserves scroll clearance and uses bottomInset to separate stacked actions.
 */
export const FloatingActionButton = forwardRef<View, FloatingActionButtonProps>(
  function FloatingActionButton({ bottomInset = 0, ...props }, ref) {
    const pinned = useMemo(
      () => [styles.pinned, { bottom: FLOATING_GAP + bottomInset }],
      [bottomInset],
    );
    return <FloatingButton ref={ref} {...props} style={pinned} />;
  },
);

/**
 * Icon buttons sharing one capsule chrome, sized by its buttons. Style each with the `floating`
 * icon-button chrome: a `40×40` circle centred inside the `46px` interior with a uniform `3px`
 * concentric inset, so the buttons meet edge to edge and the end glyphs centre half a control in
 * from the chrome's ends. Pass `floating={false}` when the capsule sits inline in a header.
 */
export function FloatingCapsule({
  children,
  floating = true,
  style,
  testID,
}: {
  children: ReactNode;
  floating?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}) {
  return (
    <View style={[styles.capsule, !floating && styles.inlineCapsule, style]} testID={testID}>
      {children}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  button: {
    ...floatingChrome(theme),
    width: FLOATING_CONTROL_SIZE,
    height: FLOATING_CONTROL_SIZE,
    alignItems: "center",
    justifyContent: "center",
  },
  pinned: {
    position: "absolute",
    right: FLOATING_RAIL,
  },
  capsule: {
    ...floatingChrome(theme),
    height: FLOATING_CONTROL_SIZE,
    paddingHorizontal: FLOATING_CAPSULE_END_INSET,
    flexDirection: "row",
    alignItems: "center",
  },
  inlineCapsule: {
    boxShadow: "none",
    shadowOpacity: 0,
    shadowRadius: 0,
    shadowOffset: { width: 0, height: 0 },
    elevation: 0,
  },
  labeled: {
    width: "auto",
    minWidth: FLOATING_CONTROL_SIZE,
    paddingHorizontal: theme.spacing[4],
    flexDirection: "row",
    gap: theme.spacing[2],
  },
  primary: {
    backgroundColor: theme.colors.accent,
    borderColor: theme.colors.accent,
  },
  primaryPressed: {
    backgroundColor: theme.colors.accentBright,
    borderColor: theme.colors.accentBright,
  },
  label: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  primaryLabel: { color: theme.colors.accentForeground, fontSize: theme.fontSize.base },
  disabled: { opacity: theme.opacity[50] },
  pressed: {
    backgroundColor: theme.colors.surface3,
  },
  glyph: {
    color: theme.colors.foreground,
  },
  primaryGlyph: {
    color: theme.colors.accentForeground,
  },
}));
