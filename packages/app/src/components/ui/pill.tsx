import {
  useCallback,
  useMemo,
  useState,
  type ComponentType,
  type ReactNode,
  type Ref,
} from "react";
import {
  Pressable,
  Text,
  View,
  type StyleProp,
  type ViewProps,
  type ViewStyle,
} from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { Theme } from "@/styles/theme";
import { TOUCH_TARGET } from "./control-geometry";
import { PressHighlight } from "./press-highlight";
import type { PressHighlightProps } from "./press-highlight.types";
import { PressRow } from "./press-row";

/** A pill's visible height. A short label would otherwise clamp the corner radius. */
export const PILL_HEIGHT = 32;
/** The size of a pill's icon glyph. */
export const PILL_ICON_SIZE = 14;

type PillPressProps = Omit<
  PressHighlightProps,
  "style" | "children" | "highlightStyle" | "testID" | "onPointerEnter" | "onPointerLeave"
>;

export interface PillProps extends PillPressProps {
  /** The pill's visible body, such as the anchor for its popover or menu. */
  ref?: Ref<View>;
  /** A glyph `PILL_ICON_SIZE` across, or a spinner while the pill's action runs. */
  icon?: ReactNode;
  label?: string;
  /**
   * After the label, such as a count. It sits beside the pill's press target: a press on passive
   * content presses the pill, and a button inside it presses on its own.
   */
  trailing?: ReactNode;
  /** Raised, as while the pill's menu or popover is open. */
  raised?: boolean;
  /** The pill for what is on screen: raised, with its label in the foreground colour. */
  selected?: boolean;
  /**
   * Takes presses across a full touch-target line centred on the pill, for pills that wrap in
   * lines. The pill still draws `PILL_HEIGHT` tall; the line adds the rest above and below it.
   */
  touchLine?: boolean;
  /** Added to the pill, such as a width limit. */
  style?: StyleProp<ViewStyle>;
  /** On the press target: the button that assistive tech and tests press. */
  testID?: string;
  onPointerEnter?: ViewProps["onPointerEnter"];
  onPointerLeave?: ViewProps["onPointerLeave"];
}

/**
 * A rounded button with an icon and a short label, raised while hovered, pressed or open: the
 * pills above the composer and the plugin items at the top of the phone sidebar.
 */
export function Pill({
  ref,
  icon,
  label,
  trailing,
  raised = false,
  selected = false,
  touchLine = false,
  style,
  testID,
  onPointerEnter,
  onPointerLeave,
  onHoverIn,
  onHoverOut,
  onPress,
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
  const isRaised = raised || selected || (hovered && !disabled);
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
  const actions = useMemo(
    () =>
      trailing ? (
        <PressHighlight
          onPress={onPress}
          disabled={disabled}
          accessible={false}
          focusable={false}
          style={styles.trailing}
          highlightStyle={pillStyles.bodyActive}
        >
          {trailing}
        </PressHighlight>
      ) : null,
    [disabled, onPress, trailing],
  );
  const pill = (
    <PressRow
      {...pressProps}
      ref={ref}
      style={pillStyle}
      pressTargetStyle={styles.pressTarget}
      highlightStyle={pillStyles.bodyActive}
      pressTestID={testID}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onHoverIn={handleHoverIn}
      onHoverOut={handleHoverOut}
      onPress={onPress}
      disabled={disabled}
      contentStyle={styles.content}
      actions={actions}
    >
      {icon ? <View style={styles.icon}>{icon}</View> : null}
      {label ? (
        <Text
          numberOfLines={1}
          style={[pillStyles.label, styles.label, selected && pillStyles.labelActive]}
        >
          {label}
        </Text>
      ) : null}
    </PressRow>
  );
  if (!touchLine) return pill;
  // The line's own press covers the strips above and below the pill; the pill's target, drawn
  // over it, takes every press on the pill and shows the highlight.
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessible={false}
      focusable={false}
      style={styles.touchLine}
    >
      {pill}
    </Pressable>
  );
}

type IconComponent = ComponentType<{ size: number; color: string }>;

function PillIconGlyph({ icon: Icon, color }: { icon: IconComponent; color: string }) {
  return <Icon size={PILL_ICON_SIZE} color={color} />;
}

const ThemedPillIconGlyph = withUnistyles(PillIconGlyph);
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const selectedIconMapping = (theme: Theme) => ({ color: theme.colors.foreground });

/** An icon component drawn as a pill's glyph, in the colour of the pill's label. */
export function PillIcon({ icon, selected = false }: { icon: IconComponent; selected?: boolean }) {
  return (
    <ThemedPillIconGlyph icon={icon} uniProps={selected ? selectedIconMapping : mutedIconMapping} />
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
    borderRadius: theme.borderRadius["2xl"],
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.borderAccent,
    backgroundColor: theme.colors.surface1,
  },
  bodyActive: {
    backgroundColor: theme.colors.surface2,
  },
  label: {
    fontSize: theme.fontSize.sm,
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
  // The press target follows the pill's corners, so the fill and the Android ripple do too.
  pressTarget: {
    borderRadius: theme.borderRadius["2xl"],
  },
  content: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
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
  },
  label: {
    flexShrink: 1,
  },
  trailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    borderRadius: theme.borderRadius.full,
  },
  disabled: {
    opacity: theme.opacity[50],
  },
  touchLine: {
    paddingVertical: (TOUCH_TARGET - PILL_HEIGHT) / 2,
  },
}));
