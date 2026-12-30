import { AppearanceText as Text } from "@/appearance/text";
import { useCallback, useMemo, type ReactElement, type ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import {
  controlIconSize,
  createControlGeometry,
  type ControlSize,
} from "@/components/ui/control-geometry";
import type { Theme } from "@/styles/theme";
import { DropdownMenuTrigger, type DropdownMenuTriggerProps } from "@/components/ui/dropdown-menu";
import { useContainedControlSize } from "@/components/ui/control-size";

const ThemedChevronDown = withUnistyles(ChevronDown);

const chevronColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});

interface DropdownTriggerProps extends Omit<DropdownMenuTriggerProps, "children" | "style"> {
  /** The selected option's label. */
  children: string;
  /** Icon or swatch before the label. */
  leading?: ReactNode;
  size?: ControlSize;
}

export interface DropdownTriggerViewProps {
  /** The selected option's label. */
  children: string;
  /** Icon or swatch before the label. */
  leading?: ReactNode;
  size?: ControlSize;
  disabled?: boolean;
  hovered?: boolean;
  open?: boolean;
  pressed?: boolean;
  testID?: string;
}

function useDropdownTriggerPresentation({
  size: sizeProp,
  disabled,
}: {
  size?: ControlSize;
  disabled?: boolean | null;
}) {
  const containedSize = useContainedControlSize();
  const size = sizeProp ?? containedSize ?? "md";
  const sizeStyle = size === "sm" ? styles.sm : styles.md;
  const labelStyle = useMemo(() => [styles.label, size === "sm" && styles.labelSm], [size]);
  const resolveStyle = useCallback(
    (pressed: boolean, hovered: boolean, open = false) => [
      styles.base,
      sizeStyle,
      !disabled && (hovered || open) ? styles.hovered : null,
      !disabled && pressed ? styles.pressed : null,
      disabled ? styles.disabled : null,
    ],
    [disabled, sizeStyle],
  );
  return { size, labelStyle, resolveStyle };
}

function DropdownTriggerContent({
  children,
  leading,
  size,
  labelStyle,
}: {
  children: string;
  leading?: ReactNode;
  size: ControlSize;
  labelStyle: ReturnType<typeof useDropdownTriggerPresentation>["labelStyle"];
}): ReactElement {
  return (
    <>
      {leading}
      <Text style={labelStyle} numberOfLines={1}>
        {children}
      </Text>
      <View style={styles.chevron}>
        <ThemedChevronDown size={controlIconSize[size]} uniProps={chevronColorMapping} />
      </View>
    </>
  );
}

/**
 * The visual face of `DropdownTrigger` without its own pressable wrapper, for controls such as
 * `SelectField` that host the same trigger chrome beside a `Combobox`.
 */
export function DropdownTriggerView({
  children,
  leading,
  size: sizeProp,
  disabled,
  hovered = false,
  open = false,
  pressed = false,
  testID,
}: DropdownTriggerViewProps): ReactElement {
  const { size, labelStyle, resolveStyle } = useDropdownTriggerPresentation({
    size: sizeProp,
    disabled,
  });
  const triggerStyle = useMemo(
    () => resolveStyle(pressed, hovered, open),
    [hovered, open, pressed, resolveStyle],
  );

  return (
    <View pointerEvents="none" style={triggerStyle} testID={testID}>
      <DropdownTriggerContent leading={leading} size={size} labelStyle={labelStyle}>
        {children}
      </DropdownTriggerContent>
    </View>
  );
}

/**
 * A select-style menu trigger: the selected value plus a chevron, drawn with the
 * outline Button's chrome and size scale so a dropdown and a button in the same
 * row share one geometry. Callers pick a size; they don't style it.
 */
export function DropdownTrigger({
  children,
  leading,
  size: sizeProp,
  disabled,
  ...props
}: DropdownTriggerProps): ReactElement {
  const { size, labelStyle, resolveStyle } = useDropdownTriggerPresentation({
    size: sizeProp,
    disabled,
  });
  const triggerStyle = useCallback(
    ({ pressed, hovered, open }: { pressed: boolean; hovered: boolean; open: boolean }) =>
      resolveStyle(pressed, hovered, open),
    [resolveStyle],
  );

  return (
    <DropdownMenuTrigger {...props} disabled={disabled} style={triggerStyle}>
      <DropdownTriggerContent leading={leading} size={size} labelStyle={labelStyle}>
        {children}
      </DropdownTriggerContent>
    </DropdownMenuTrigger>
  );
}

const styles = StyleSheet.create((theme) => {
  const geometry = createControlGeometry(theme);
  return {
    base: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[2],
      borderWidth: 1,
      borderColor: theme.colors.borderAccent,
      backgroundColor: "transparent",
    },
    sm: geometry.buttonSm,
    md: geometry.buttonMd,
    hovered: {
      backgroundColor: theme.colors.interactionHighlight,
      borderColor: theme.colors.borderFocus,
    },
    pressed: {
      opacity: 0.85,
    },
    disabled: {
      opacity: theme.opacity[50],
    },
    label: {
      flexShrink: 1,
      color: theme.colors.foreground,
      ...geometry.buttonTextMd,
    },
    labelSm: geometry.buttonTextSm,
    chevron: {
      transform: [{ translateY: 1 }],
    },
  };
});
