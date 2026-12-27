import { isIOS } from "@/constants/platform";
import { iosGroupColor } from "@/styles/ios-surfaces";
import { useCallback, useMemo, useState, type ReactNode, type Ref } from "react";
import { Text, View, type StyleProp, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { PressHighlight } from "./press-highlight";
import type { PressHighlightProps } from "./press-highlight.types";

/** A pill's visible height. A short label would otherwise clamp the corner radius. */
export const PILL_HEIGHT = isIOS ? 40 : 32;
/** The size of a pill's icon glyph. */
export const PILL_ICON_SIZE = 14;

type PillPressProps = Omit<PressHighlightProps, "style" | "children" | "highlightStyle">;

export interface PillProps extends PillPressProps {
  /** The pill, such as the anchor for its popover or menu. */
  ref?: Ref<View>;
  /** A glyph `PILL_ICON_SIZE` across, or a spinner while the pill's action runs. */
  icon?: ReactNode;
  label?: string;
  /** Passive content after the label, such as a chevron. A press on it presses the pill. */
  trailing?: ReactNode;
  /** Raised, as while the pill's menu or popover is open. */
  raised?: boolean;
  /** Added to the pill, such as a width limit. */
  style?: StyleProp<ViewStyle>;
}

/**
 * A rounded button with an icon and a short label, raised while hovered, pressed or open: the
 * pills above the composer. The pill is the button, so its label and trailing content are the
 * button's content.
 */
export function Pill({
  ref,
  icon,
  label,
  trailing,
  raised = false,
  style,
  onHoverIn,
  onHoverOut,
  disabled,
  ...pressProps
}: PillProps) {
  const [hovered, setHovered] = useState(false);
  const handleHoverIn = useCallback<NonNullable<PillProps["onHoverIn"]>>(
    (event) => {
      setHovered(true);
      onHoverIn?.(event);
    },
    [onHoverIn],
  );
  const handleHoverOut = useCallback<NonNullable<PillProps["onHoverOut"]>>(
    (event) => {
      setHovered(false);
      onHoverOut?.(event);
    },
    [onHoverOut],
  );
  const isRaised = raised || (hovered && !disabled);
  const pillStyle = useMemo(
    () => [
      pillStyles.body,
      styles.pill,
      isRaised && pillStyles.bodyActive,
      disabled && styles.disabled,
      style,
    ],
    [disabled, isRaised, style],
  );
  return (
    <PressHighlight
      {...pressProps}
      ref={ref}
      collapsable={ref ? false : undefined}
      disabled={disabled}
      onHoverIn={handleHoverIn}
      onHoverOut={handleHoverOut}
      style={pillStyle}
      highlightStyle={pillStyles.bodyActive}
    >
      {icon ? <View style={styles.icon}>{icon}</View> : null}
      {label ? (
        <Text numberOfLines={1} style={[pillStyles.label, styles.label]}>
          {label}
        </Text>
      ) : null}
      {trailing}
    </PressHighlight>
  );
}

/** A pill's look, for pills that draw their own content: a status mark or a diff count. */
export const pillStyles = StyleSheet.create((theme) => ({
  body: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minHeight: PILL_HEIGHT,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1],
    // Match the composer's 16px tangent point. The 32px floor prevents short labels from
    // clamping the radius and pulling the point where the curve meets the straight edge inward.
    borderRadius: isIOS ? 22 : theme.borderRadius["2xl"],
    borderWidth: isIOS ? StyleSheet.hairlineWidth : theme.borderWidth[1],
    borderColor: theme.colors.borderAccent,
    backgroundColor: isIOS ? iosGroupColor(theme) : theme.colors.surface1,
  },
  bodyActive: {
    backgroundColor: isIOS ? theme.colors.surface3 : theme.colors.surface2,
  },
  label: {
    fontSize: isIOS ? 14 : theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  labelActive: {
    color: theme.colors.foreground,
  },
}));

const styles = StyleSheet.create((theme) => ({
  pill: {
    flexShrink: 1,
    minWidth: 0,
  },
  icon: {
    width: 16,
    height: 16,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    overflow: "hidden",
    pointerEvents: "none",
  },
  label: {
    flexShrink: 1,
  },
  disabled: {
    opacity: theme.opacity[50],
  },
}));
