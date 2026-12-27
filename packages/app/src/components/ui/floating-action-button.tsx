import { forwardRef, useCallback, useMemo, useState, type ReactNode } from "react";
import { Text, View, type StyleProp, type ViewStyle } from "react-native";
import type { LucideIcon } from "lucide-react-native";
import { StyleSheet } from "react-native-unistyles";
import { PressHighlight } from "@/components/ui/press-highlight";
import {
  IconButtonChromeOrientationProvider,
  iconButtonChromeGlyphSize,
  type IconButtonChromeOrientation,
} from "@/components/ui/icon-button-chrome";
import { useIsCompactFormFactor } from "@/constants/layout";
import {
  FLOATING_CAPSULE_END_INSET,
  FLOATING_CONTROL_SIZE,
  FLOATING_GAP,
  FLOATING_RAIL,
} from "./floating-control";
import { getPillMaterial, PillSurface } from "./pill-surface";
import { solidPillSurfaceStyles } from "./pill-surface.solid";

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
  const [pressed, setPressed] = useState(false);
  const handlePressIn = useCallback(() => setPressed(true), []);
  const handlePressOut = useCallback(() => setPressed(false), []);
  const accessibilityState = useMemo(() => ({ disabled }), [disabled]);
  const buttonStyle = useMemo(() => [styles.buttonInner, label ? styles.labeled : null], [label]);
  return (
    <PillSurface
      tone={tone}
      interactive={!disabled}
      disabled={disabled}
      pressed={pressed}
      style={[styles.buttonSurface, label && styles.labeledSurface, style]}
    >
      <PressHighlight
        ref={ref}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={accessibilityState}
        disabled={disabled}
        onPressIn={handlePressIn}
        onPressOut={handlePressOut}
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
    </PillSurface>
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

export type FloatingCapsuleOrientation = IconButtonChromeOrientation;

/**
 * Icon buttons sharing one capsule chrome, sized by its buttons. Style each with the `floating`
 * icon-button chrome: a `40×40` circle centred inside the `46px` interior with a uniform `3px`
 * concentric inset, so the buttons meet edge to edge and the end glyphs centre half a control in
 * from the chrome's ends. Pass `floating={false}` when the capsule sits inline in a header, and
 * `orientation="vertical"` inside a vertical bar column.
 */
export function FloatingCapsule({
  children,
  floating = true,
  orientation = "horizontal",
  style,
  testID,
}: {
  children: ReactNode;
  floating?: boolean;
  orientation?: FloatingCapsuleOrientation;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}) {
  const isVertical = orientation === "vertical";
  const glassCapsuleStyle = useMemo(
    () => [isVertical ? styles.verticalCapsule : styles.capsule, style],
    [isVertical, style],
  );
  const solidCapsuleStyle = useMemo(
    () => [
      solidPillSurfaceStyles.surface,
      !floating && solidPillSurfaceStyles.inline,
      isVertical ? styles.verticalCapsule : styles.capsule,
      style,
    ],
    [floating, isVertical, style],
  );
  // Horizontal is the default orientation context; only vertical capsules need a provider.
  const content = isVertical ? (
    <IconButtonChromeOrientationProvider value="vertical">
      {children}
    </IconButtonChromeOrientationProvider>
  ) : (
    children
  );
  if (getPillMaterial() === "solid") {
    return (
      <View style={solidCapsuleStyle} testID={testID}>
        {content}
      </View>
    );
  }
  return (
    <PillSurface floating={floating} style={glassCapsuleStyle} testID={testID}>
      {content}
    </PillSurface>
  );
}

const styles = StyleSheet.create((theme) => ({
  buttonSurface: {
    width: FLOATING_CONTROL_SIZE,
    height: FLOATING_CONTROL_SIZE,
  },
  labeledSurface: {
    width: "auto",
    minWidth: FLOATING_CONTROL_SIZE,
  },
  buttonInner: {
    flex: 1,
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
  },
  pinned: {
    position: "absolute",
    right: FLOATING_RAIL,
  },
  capsule: {
    height: FLOATING_CONTROL_SIZE,
    paddingHorizontal: FLOATING_CAPSULE_END_INSET,
    flexDirection: "row",
    alignItems: "center",
  },
  verticalCapsule: {
    width: FLOATING_CONTROL_SIZE,
    paddingVertical: FLOATING_CAPSULE_END_INSET,
    flexDirection: "column",
    alignItems: "center",
  },
  labeled: {
    paddingHorizontal: theme.spacing[4],
    flexDirection: "row",
    gap: theme.spacing[2],
  },
  label: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  primaryLabel: { color: theme.colors.accentForeground, fontSize: theme.fontSize.base },
  glyph: {
    color: theme.colors.foreground,
  },
  primaryGlyph: {
    color: theme.colors.accentForeground,
  },
}));
