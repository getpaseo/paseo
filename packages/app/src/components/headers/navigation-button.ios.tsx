import { Button, Host } from "@expo/ui/swift-ui";
import {
  buttonBorderShape,
  buttonStyle,
  controlSize,
  labelStyle,
} from "@expo/ui/swift-ui/modifiers";
import { withUnistyles } from "react-native-unistyles";
import { TOUCH_TARGET } from "@/components/ui/control-geometry";
import { getPillMaterial } from "@/components/ui/pill-surface";
import type { Theme } from "@/styles/theme";
import type { NavigationButtonProps } from "./navigation-button";

const ThemedHost = withUnistyles(Host);
const hostStyle = { width: TOUCH_TARGET, height: TOUCH_TARGET };
const hostTheme = (theme: Theme) => ({
  colorScheme: theme.colorScheme,
  seedColor: theme.colors.foreground,
});
const modifiers = [
  buttonStyle(getPillMaterial() === "glass" ? "glass" : "bordered"),
  labelStyle("iconOnly"),
  buttonBorderShape("circle"),
  controlSize("large"),
];

export function NavigationButton({ kind, label, onPress, testID }: NavigationButtonProps) {
  return (
    <ThemedHost uniProps={hostTheme} ignoreSafeArea="all" style={hostStyle}>
      <Button
        testID={testID}
        label={label}
        systemImage={kind === "menu" ? "line.3.horizontal.decrease" : "chevron.backward"}
        onPress={onPress}
        modifiers={modifiers}
      />
    </ThemedHost>
  );
}
