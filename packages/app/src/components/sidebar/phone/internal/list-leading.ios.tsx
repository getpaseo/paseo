import { Button, Host, HStack, Image, Spacer, Text } from "@expo/ui/swift-ui";
import {
  accessibilityIdentifier,
  accessibilityLabel,
  buttonBorderShape,
  buttonStyle,
  controlSize,
  font,
  foregroundStyle,
  lineLimit,
} from "@expo/ui/swift-ui/modifiers";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { FLOATING_CONTROL_SIZE } from "@/components/ui/floating-control";
import { getPillMaterial } from "@/components/ui/pill-surface";
import { builtinSidebarNavLabelKey } from "@/sidebar-nav";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import type { Theme } from "@/styles/theme";

const ThemedHost = withUnistyles(Host);
const hostTheme = (theme: Theme) => ({
  colorScheme: theme.colorScheme,
  seedColor: theme.colors.foreground,
});

/** Search opens the same command center as the keyboard shortcut, including its recent results. */
export function PhoneListLeading() {
  const { t } = useTranslation();
  const open = useKeyboardShortcutsStore((state) => state.setCommandCenterOpen);
  const openSearch = useCallback(() => open(true), [open]);
  const label = t(builtinSidebarNavLabelKey("search"));
  return (
    <ThemedHost uniProps={hostTheme} style={styles.host} ignoreSafeArea="all">
      <Button
        onPress={openSearch}
        modifiers={[
          buttonStyle(getPillMaterial() === "glass" ? "glass" : "bordered"),
          buttonBorderShape("capsule"),
          controlSize("large"),
          accessibilityLabel(label),
          accessibilityIdentifier("sidebar-search"),
        ]}
      >
        <HStack
          spacing={8}
          modifiers={[
            font({ textStyle: "callout" }),
            foregroundStyle({ type: "hierarchical", style: "secondary" }),
          ]}
        >
          <Image systemName="magnifyingglass" />
          <Text modifiers={[lineLimit(1)]}>{label}</Text>
          <Spacer minLength={0} />
        </HStack>
      </Button>
    </ThemedHost>
  );
}

const styles = StyleSheet.create({
  host: { flex: 1, minWidth: 0, height: FLOATING_CONTROL_SIZE },
});
