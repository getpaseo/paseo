import { forwardRef, useCallback, useMemo, type ReactElement, type ReactNode } from "react";
import { Text, View, type PressableStateCallbackType } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import { ComboboxTrigger, type ComboboxTriggerState } from "@/components/ui/combobox-trigger";
import { CONTROL_HEIGHTS } from "@/components/ui/control-geometry";
import { Shortcut } from "@/components/ui/shortcut";
import { useShortcutKeys } from "@/keyboard";
import type { SurfaceBackdrop } from "@/styles/surface-backdrop";
import { ICON_SIZE, type Theme } from "@/styles/theme";

/**
 * `badge` is the desktop meta row: a borderless pill that names its field in a tooltip.
 * `field` is the compact form: a full-width filled box with the field's label inside, above the
 * value, so the whole field is one tap target.
 */
export type FieldTriggerVariant = "badge" | "field";

const ThemedChevronDown = withUnistyles(ChevronDown);
const extraMutedColor = (theme: Theme) => ({ color: theme.colors.foregroundExtraMuted });

// Extra-muted: the chevron is an affordance, not information, and sits behind its label.
function Chevron({ size }: { size: number }): ReactElement {
  return (
    <View style={styles.chevron}>
      <ThemedChevronDown size={size} uniProps={extraMutedColor} />
    </View>
  );
}

const chevronMd = <Chevron size={ICON_SIZE.sm} />;
const chevronSm = <Chevron size={ICON_SIZE.xs} />;

export type FieldTriggerSize = "sm" | "md";

export interface FieldTriggerContentProps {
  variant: FieldTriggerVariant;
  /** `sm` matches `size="sm"` pill buttons and labels on dense badge rows. Defaults to `md`. */
  size?: FieldTriggerSize;
  /** The field's name, shown inside a `field`. */
  label: string;
  icon: ReactNode;
  value: string;
  /** A word before the value that a badge needs because it shows no label, such as "from". */
  qualifier?: string;
  /** Secondary text after the value, such as a terminal profile's name. */
  detail?: string;
}

function resolveValueStyle(variant: FieldTriggerVariant, size: FieldTriggerSize) {
  if (variant === "field") return styles.fieldValue;
  return size === "sm" ? styles.valueSm : styles.value;
}

export function FieldTriggerContent({
  variant,
  size = "md",
  label,
  icon,
  value,
  qualifier,
  detail,
}: FieldTriggerContentProps): ReactElement {
  const isSmallBadge = variant === "badge" && size === "sm";
  const valueStyle = resolveValueStyle(variant, size);
  const valueLine = (
    <>
      <View style={isSmallBadge ? styles.iconBoxSm : styles.iconBox}>{icon}</View>
      <Text style={valueStyle} numberOfLines={1}>
        {qualifier && variant === "badge" ? <Text style={styles.detail}>{qualifier} </Text> : null}
        {value}
        {detail ? <Text style={styles.detail}> {detail}</Text> : null}
      </Text>
    </>
  );
  if (variant === "badge") {
    return (
      <>
        {valueLine}
        {isSmallBadge ? chevronSm : chevronMd}
      </>
    );
  }
  return (
    <>
      <View style={styles.fieldBody}>
        <Text style={styles.fieldLabel} numberOfLines={1}>
          {label}
        </Text>
        <View style={styles.fieldValueLine}>{valueLine}</View>
      </View>
      {chevronMd}
    </>
  );
}

/** Pressable style for a field trigger, for triggers that bring their own Pressable. */
export function useFieldTriggerStyle(
  variant: FieldTriggerVariant,
  disabled: boolean,
  bordered = false,
) {
  return useCallback(
    (state: PressableStateCallbackType & { hovered?: boolean }) => [
      variant === "field" ? styles.field : styles.badge,
      variant === "badge" && bordered ? styles.badgeBordered : null,
      !disabled && Boolean(state.hovered) && styles.highlighted,
      !disabled &&
        state.pressed &&
        (variant === "field" ? styles.highlighted : styles.badgePressed),
      disabled && styles.disabled,
    ],
    [bordered, disabled, variant],
  );
}

function resolveFieldTriggerBackdrop(
  variant: FieldTriggerVariant,
  hovered: boolean,
  pressed: boolean,
): SurfaceBackdrop {
  if (variant === "field") {
    return hovered || pressed ? "surface2" : "surface1";
  }
  return hovered && !pressed ? "surface2" : "surface0";
}

export interface FieldTriggerInteractionState {
  hovered: boolean;
  pressed: boolean;
  backdrop: SurfaceBackdrop;
}

export interface FieldTriggerProps extends Omit<FieldTriggerContentProps, "icon"> {
  icon: ReactNode | ((state: FieldTriggerInteractionState) => ReactNode);
  /** What a screen reader announces; defaults to `label`. */
  accessibilityLabel?: string;
  onPress: () => void;
  disabled?: boolean;
  /** Desktop hover hint; badges only, since a field shows its label. */
  tooltip?: string;
  shortcutAction?: string;
  testID?: string;
}

/** A field trigger that anchors a Combobox. */
export const FieldTrigger = forwardRef<View, FieldTriggerProps>(function FieldTrigger(
  {
    accessibilityLabel,
    onPress,
    disabled = false,
    tooltip,
    shortcutAction,
    testID,
    icon,
    ...content
  },
  ref,
): ReactElement {
  const style = useFieldTriggerStyle(content.variant, disabled);
  const shortcutKeys = useShortcutKeys(shortcutAction ?? null);
  const tooltipContent = useMemo(
    () =>
      content.variant === "badge" && tooltip ? (
        <View style={styles.tooltipRow}>
          <Text style={styles.tooltipText}>{tooltip}</Text>
          {shortcutKeys ? <Shortcut chord={shortcutKeys} /> : null}
        </View>
      ) : undefined,
    [content.variant, tooltip, shortcutKeys],
  );
  const renderDynamicContent = useCallback(
    ({ hovered, pressed }: ComboboxTriggerState) => {
      const effectiveHovered = !disabled && hovered;
      const effectivePressed = !disabled && pressed;
      return (
        <FieldTriggerContent
          {...content}
          icon={
            typeof icon === "function"
              ? icon({
                  hovered: effectiveHovered,
                  pressed: effectivePressed,
                  backdrop: resolveFieldTriggerBackdrop(
                    content.variant,
                    effectiveHovered,
                    effectivePressed,
                  ),
                })
              : icon
          }
        />
      );
    },
    [content, disabled, icon],
  );
  return (
    <ComboboxTrigger
      ref={ref}
      chevron={null}
      block={content.variant === "field"}
      testID={testID}
      onPress={onPress}
      disabled={disabled}
      style={style}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? content.label}
      tooltip={tooltipContent}
    >
      {typeof icon === "function" ? (
        renderDynamicContent
      ) : (
        <FieldTriggerContent {...content} icon={icon} />
      )}
    </ComboboxTrigger>
  );
});

// Height of a badge. The desktop row sizes from it.
export const FIELD_BADGE_HEIGHT = CONTROL_HEIGHTS.sm;
// Height of a compact field: label line plus value line. The compact stack reserves rows from it.
export const FIELD_HEIGHT = 56;

const styles = StyleSheet.create((theme) => ({
  badge: {
    flexDirection: "row",
    alignItems: "center",
    height: FIELD_BADGE_HEIGHT,
    maxWidth: 240,
    overflow: "hidden",
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius["2xl"],
    gap: theme.spacing[1],
  },
  badgeBordered: {
    borderRadius: theme.borderRadius.full,
    borderWidth: 1,
    borderColor: theme.colors.borderAccent,
    backgroundColor: theme.colors.surface0,
    paddingHorizontal: theme.spacing[3],
  },
  field: {
    flexDirection: "row",
    alignItems: "center",
    height: FIELD_HEIGHT,
    paddingLeft: theme.spacing[3],
    paddingRight: theme.spacing[3],
    borderRadius: theme.borderRadius.xl,
    backgroundColor: theme.colors.surface1,
    gap: theme.spacing[2],
  },
  highlighted: {
    backgroundColor: theme.colors.surface2,
  },
  badgePressed: {
    backgroundColor: theme.colors.surface0,
  },
  disabled: {
    opacity: 0.6,
  },
  // Optical: the chevron's ink sits high in its box.
  chevron: {
    flexShrink: 0,
    transform: [{ translateY: 1 }],
  },
  iconBox: {
    width: theme.iconSize.md,
    height: theme.iconSize.md,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  iconBoxSm: {
    width: theme.iconSize.sm,
    height: theme.iconSize.sm,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  value: {
    minWidth: 0,
    flexShrink: 1,
    fontSize: theme.fontSize.base,
    color: theme.colors.foregroundMuted,
  },
  valueSm: {
    minWidth: 0,
    flexShrink: 1,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foregroundMuted,
  },
  fieldBody: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing[0.5],
  },
  fieldLabel: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  fieldValueLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  fieldValue: {
    minWidth: 0,
    flexShrink: 1,
    fontSize: theme.fontSize.base,
    color: theme.colors.foreground,
  },
  detail: {
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundExtraMuted,
  },
  tooltipRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
}));
