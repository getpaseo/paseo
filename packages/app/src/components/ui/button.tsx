import { AppearanceText as Text } from "@/appearance/text";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useContainedControlSize } from "@/components/ui/control-size";
import {
  default as React,
  useCallback,
  useMemo,
  type ComponentType,
  type PropsWithChildren,
  type ReactElement,
  type ReactNode,
} from "react";
import { Pressable, View } from "react-native";
import type {
  PressableProps,
  PressableStateCallbackType,
  StyleProp,
  TextStyle,
  ViewStyle,
} from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  controlIconSize,
  createControlGeometry,
  type ControlSize,
} from "@/components/ui/control-geometry";
import { ShortcutToneProvider, type ShortcutTone } from "@/components/ui/shortcut";
import type { Theme } from "@/styles/theme";

type ButtonVariant = "default" | "secondary" | "outline" | "ghost" | "destructive";

type LeftIcon =
  | ReactElement
  | ComponentType<{ color: string; size: number }>
  | ((color: string) => ReactElement)
  | null;

interface ButtonIconProps {
  loading: boolean;
  leftIcon?: LeftIcon;
  iconSize: number;
  iconColor: string;
}

function ButtonIcon({ loading, leftIcon, iconSize, iconColor }: ButtonIconProps) {
  const slotStyle = useMemo(
    () =>
      leftIcon
        ? {
            width: iconSize,
            height: iconSize,
            alignItems: "center" as const,
            justifyContent: "center" as const,
          }
        : undefined,
    [iconSize, leftIcon],
  );
  if (loading) {
    // Match the icon slot dimensions so swapping to a spinner keeps the button width locked.
    return (
      <View style={slotStyle}>
        <LoadingSpinner size={leftIcon ? iconSize : "small"} color={iconColor} />
      </View>
    );
  }

  if (!leftIcon) return null;

  if (typeof leftIcon === "object" && "type" in leftIcon) {
    return <View>{leftIcon}</View>;
  }

  if (
    typeof leftIcon === "function" &&
    !leftIcon.prototype?.isReactComponent &&
    leftIcon.length > 0
  ) {
    return (
      <View style={slotStyle}>{(leftIcon as (color: string) => ReactElement)(iconColor)}</View>
    );
  }

  const Icon = leftIcon as ComponentType<{ color: string; size: number }>;
  return (
    <View style={slotStyle}>
      <Icon color={iconColor} size={iconSize} />
    </View>
  );
}

const ThemedButtonIcon = withUnistyles(ButtonIcon);

const foregroundIconMapping = (theme: Theme) => ({ iconColor: theme.colors.foreground });
const foregroundMutedIconMapping = (theme: Theme) => ({
  iconColor: theme.colors.foregroundMuted,
});
const accentForegroundIconMapping = (theme: Theme) => ({
  iconColor: theme.colors.accentForeground,
});
const destructiveForegroundIconMapping = (theme: Theme) => ({
  iconColor: theme.colors.destructiveForeground,
});

const styles = StyleSheet.create((theme) => {
  const geometry = createControlGeometry(theme);

  return {
    base: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: theme.spacing[2],
      borderRadius: theme.borderRadius.lg,
      borderWidth: 1,
      borderColor: "transparent",
    },
    md: {
      ...geometry.buttonMd,
    },
    sm: {
      ...geometry.buttonSm,
    },
    iconOnlySm: geometry.buttonIconOnlySm,
    iconOnlyMd: geometry.buttonIconOnlyMd,
    default: {
      backgroundColor: theme.colors.accent,
      borderColor: theme.colors.accent,
    },
    defaultHovered: {
      backgroundColor: theme.colors.accentHover,
      borderColor: theme.colors.accentHover,
    },
    secondary: {
      backgroundColor: theme.colors.surface3,
      borderColor: theme.colors.surface3,
    },
    secondaryHovered: {
      backgroundColor: theme.colors.surface4,
      borderColor: theme.colors.surface4,
    },
    outline: {
      backgroundColor: "transparent",
      borderColor: theme.colors.borderAccent,
    },
    outlineHovered: {
      backgroundColor: theme.colors.interactionHighlight,
      borderColor: theme.colors.borderFocus,
    },
    ghost: {
      backgroundColor: "transparent",
      borderColor: "transparent",
    },
    ghostHovered: {
      backgroundColor: theme.colors.interactionHighlight,
    },
    destructive: {
      backgroundColor: theme.colors.destructive,
      borderColor: theme.colors.destructive,
    },
    destructiveHovered: {
      backgroundColor: theme.colors.destructiveHover,
      borderColor: theme.colors.destructiveHover,
    },
    pressed: {
      opacity: 0.85,
    },
    disabled: {
      opacity: theme.opacity[50],
    },
    text: {
      color: theme.colors.foreground,
      ...geometry.buttonTextMd,
      fontWeight: theme.fontWeight.medium,
    },
    textSm: {
      ...geometry.buttonTextSm,
    },
    textDefault: {
      color: theme.colors.accentForeground,
    },
    textDestructive: {
      color: theme.colors.destructiveForeground,
    },
    textGhost: {
      color: theme.colors.foregroundMuted,
    },
    textGhostHovered: {
      color: theme.colors.foreground,
    },
  };
});

function shortcutToneFor(variant: ButtonVariant): ShortcutTone {
  if (variant === "default") return "accent";
  if (variant === "destructive") return "destructive";
  return "neutral";
}

function resolveIconMapping(variant: ButtonVariant, isGhostHovered: boolean) {
  if (variant === "default") {
    return accentForegroundIconMapping;
  }
  if (variant === "destructive") {
    return destructiveForegroundIconMapping;
  }
  if (variant === "ghost") {
    return isGhostHovered ? foregroundIconMapping : foregroundMutedIconMapping;
  }
  return foregroundIconMapping;
}

export function Button({
  children,
  variant = "secondary",
  size: sizeProp,
  leftIcon,
  trailing,
  style,
  textStyle,
  numberOfLines,
  disabled,
  loading = false,
  accessibilityRole,
  accessibilityState: accessibilityStateProp,
  ...props
}: PropsWithChildren<
  Omit<PressableProps, "style"> & {
    ref?: React.Ref<View>;
    variant?: ButtonVariant;
    size?: ControlSize;
    leftIcon?: LeftIcon;
    trailing?: ReactNode;
    style?: StyleProp<ViewStyle>;
    textStyle?: StyleProp<TextStyle>;
    numberOfLines?: number;
    loading?: boolean;
  }
>) {
  const containedSize = useContainedControlSize();
  const size = sizeProp ?? containedSize ?? "md";
  const isDisabled = disabled || loading;

  let variantStyle: ViewStyle;
  let hoverVariantStyle: ViewStyle;
  if (variant === "default") {
    variantStyle = styles.default;
    hoverVariantStyle = styles.defaultHovered;
  } else if (variant === "secondary") {
    variantStyle = styles.secondary;
    hoverVariantStyle = styles.secondaryHovered;
  } else if (variant === "outline") {
    variantStyle = styles.outline;
    hoverVariantStyle = styles.outlineHovered;
  } else if (variant === "ghost") {
    variantStyle = styles.ghost;
    hoverVariantStyle = styles.ghostHovered;
  } else {
    variantStyle = styles.destructive;
    hoverVariantStyle = styles.destructiveHovered;
  }

  const isIconOnly = children == null && leftIcon != null;
  const sizeStyle = size === "sm" ? styles.sm : styles.md;
  const iconOnlyStyle = size === "sm" ? styles.iconOnlySm : styles.iconOnlyMd;

  const pressableStyle = useCallback(
    ({
      pressed,
      hovered = false,
    }: PressableStateCallbackType & { hovered?: boolean }): StyleProp<ViewStyle> => [
      styles.base,
      sizeStyle,
      isIconOnly ? iconOnlyStyle : null,
      variantStyle,
      !isDisabled && hovered ? hoverVariantStyle : null,
      !isDisabled && pressed ? styles.pressed : null,
      isDisabled ? styles.disabled : null,
      style,
    ],
    [sizeStyle, isIconOnly, iconOnlyStyle, variantStyle, hoverVariantStyle, isDisabled, style],
  );

  const resolvedTextStyle = useMemo(
    () => [
      styles.text,
      size === "sm" ? styles.textSm : null,
      variant === "default" ? styles.textDefault : null,
      variant === "destructive" ? styles.textDestructive : null,
      variant === "ghost" ? styles.textGhost : null,
      textStyle,
    ],
    [size, variant, textStyle],
  );
  const hoveredGhostTextStyle = useMemo(
    () => [...resolvedTextStyle, styles.textGhostHovered],
    [resolvedTextStyle],
  );

  const accessibilityState = useMemo(
    () => ({ ...accessibilityStateProp, disabled: isDisabled, busy: loading }),
    [accessibilityStateProp, isDisabled, loading],
  );

  const shortcutTone = shortcutToneFor(variant);

  const renderChildren = useCallback(
    ({ hovered = false }: PressableStateCallbackType & { hovered?: boolean }) => {
      const isGhostHovered = !isDisabled && hovered && variant === "ghost";
      return (
        <ShortcutToneProvider tone={shortcutTone}>
          <ThemedButtonIcon
            loading={loading}
            leftIcon={leftIcon}
            iconSize={controlIconSize[size]}
            uniProps={resolveIconMapping(variant, isGhostHovered)}
          />
          {children != null ? (
            <Text
              numberOfLines={numberOfLines}
              style={isGhostHovered ? hoveredGhostTextStyle : resolvedTextStyle}
            >
              {children}
            </Text>
          ) : null}
          {trailing}
        </ShortcutToneProvider>
      );
    },
    [
      children,
      hoveredGhostTextStyle,
      isDisabled,
      leftIcon,
      loading,
      numberOfLines,
      resolvedTextStyle,
      shortcutTone,
      size,
      trailing,
      variant,
    ],
  );

  return (
    <Pressable
      {...props}
      accessibilityRole={accessibilityRole ?? "button"}
      accessibilityState={accessibilityState}
      disabled={isDisabled}
      style={pressableStyle}
    >
      {renderChildren}
    </Pressable>
  );
}
