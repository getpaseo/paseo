import Plus from "lucide-react-native/icons/plus";
import { useCallback } from "react";
import { Text, View, type PressableStateCallbackType } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ICON_SIZE } from "@/styles/theme";
import { isIOS } from "@/constants/platform";
import { useSettingsRowLayout } from "./row-density";

const ThemedPlus = withUnistyles(Plus);

type HoverState = PressableStateCallbackType & { hovered?: boolean };

/**
 * The last row of a card that lists things, adding one more. Quiet, so the list reads first: a
 * muted plus in the rows' leading slot and a muted label on the labels' rail.
 */
export function SettingsAddRow({
  label,
  onPress,
  disabled,
  testID,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  testID?: string;
}) {
  const layout = useSettingsRowLayout();
  const rowStyle = useCallback(
    ({ hovered, pressed }: HoverState) => [
      layout.row,
      styles.row,
      hovered && styles.hovered,
      pressed && styles.pressed,
      disabled && styles.disabled,
    ],
    [disabled, layout],
  );
  const iconSize = layout.controlSize === "sm" ? ICON_SIZE.sm : ICON_SIZE.md;
  return (
    <PressHighlight
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      disabled={disabled}
      style={rowStyle}
      highlightStyle={styles.pressed}
      testID={testID}
    >
      <View style={styles.leading}>
        <ThemedPlus size={isIOS ? ICON_SIZE.lg : iconSize} uniProps={mutedIconColorMapping} />
      </View>
      <Text style={[layout.title, styles.label]}>{label}</Text>
    </PressHighlight>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: { justifyContent: "flex-start" },
  // 20px slot matches avatars, status dots, and alert leading icons so every row's icon centers on
  // the same rail and labels share one left edge.
  leading: {
    width: ICON_SIZE.lg,
    marginRight: theme.spacing[3],
    alignItems: "center",
    justifyContent: "center",
  },
  label: {
    color: isIOS ? theme.colors.foreground : theme.colors.foregroundMuted,
    flexShrink: isIOS ? 1 : 0,
  },
  hovered: { backgroundColor: theme.colors.surface2 },
  pressed: { backgroundColor: theme.colors.surface3 },
  disabled: { opacity: theme.opacity[50] },
}));
