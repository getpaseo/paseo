import { useCallback, useMemo } from "react";
import { Text, View, type PressableStateCallbackType } from "react-native";
import Check from "lucide-react-native/icons/check";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { foregroundIconColorMapping } from "@/components/ui/icon-color";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ICON_SIZE } from "@/styles/theme";
import { useSettingsRowLayout } from "./row-density";

const ThemedCheck = withUnistyles(Check);

type HoverState = PressableStateCallbackType & { hovered?: boolean };

/** One of a few choices listed in a `SettingsCard`: what it is, what it means, and a trailing check. */
export function SettingsChoiceRow<Value extends string>({
  value,
  label,
  hint,
  selected,
  disabled = false,
  onSelect,
  testID,
}: {
  value: Value;
  label: string;
  hint: string;
  selected: boolean;
  disabled?: boolean;
  onSelect: (value: Value) => void;
  testID?: string;
}) {
  const layout = useSettingsRowLayout();
  const handlePress = useCallback(() => onSelect(value), [onSelect, value]);
  const accessibilityState = useMemo(() => ({ checked: selected, disabled }), [disabled, selected]);
  const rowStyle = useCallback(
    ({ hovered, pressed }: HoverState) => [
      layout.row,
      styles.row,
      Boolean(hovered) && !disabled && styles.hovered,
      pressed && !disabled && styles.pressed,
      disabled && styles.disabled,
    ],
    [disabled, layout],
  );
  const hintStyle = useMemo(() => [layout.hint, styles.hint], [layout]);

  return (
    <PressHighlight
      accessibilityRole="radio"
      accessibilityLabel={label}
      accessibilityState={accessibilityState}
      aria-checked={selected}
      disabled={disabled}
      onPress={handlePress}
      style={rowStyle}
      highlightStyle={styles.pressed}
      testID={testID}
    >
      <View style={styles.text}>
        <Text style={layout.title}>{label}</Text>
        <Text style={hintStyle}>{hint}</Text>
      </View>
      <View style={styles.checkSlot}>
        {selected ? (
          <ThemedCheck size={ICON_SIZE.sm} uniProps={foregroundIconColorMapping} />
        ) : null}
      </View>
    </PressHighlight>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexWrap: "nowrap",
    gap: theme.spacing[3],
  },
  text: {
    flex: 1,
    minWidth: 0,
  },
  hint: {
    lineHeight: Math.round(theme.fontSize.sm * 1.35),
  },
  checkSlot: {
    width: ICON_SIZE.sm,
    height: ICON_SIZE.sm,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  hovered: {
    backgroundColor: theme.colors.surface2,
  },
  pressed: {
    backgroundColor: theme.colors.surface3,
  },
  disabled: {
    opacity: theme.opacity[50],
  },
}));
