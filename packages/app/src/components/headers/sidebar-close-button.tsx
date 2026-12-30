import type { StyleProp, ViewStyle } from "react-native";
import { HeaderToggleButton } from "@/components/headers/header-toggle-button";
import { Icon } from "@/components/ui/icon";
import {
  IconButtonChromeProvider,
  useIconButtonChromeScope,
} from "@/components/ui/icon-button-chrome";
import type { ShortcutKey } from "@/utils/format-shortcut";

const NO_SHORTCUT: ShortcutKey[] = [];

interface SidebarCloseButtonProps {
  label: string;
  onPress: () => void;
  testID: string;
  nativeID?: string;
  accessibilityState?: { expanded: boolean };
  style?: StyleProp<ViewStyle>;
}

/**
 * The X that closes a compact sidebar overlay. It is the compact header's icon button, so the
 * sidebar's close reads like the header it covers; every compact sidebar uses it. In a pill it is
 * the pill's button instead.
 */
export function SidebarCloseButton({
  label,
  onPress,
  testID,
  nativeID,
  accessibilityState,
  style,
}: SidebarCloseButtonProps) {
  const inPill = useIconButtonChromeScope() === "pill";
  return (
    <IconButtonChromeProvider value={inPill ? "pill" : "header-island"}>
      <HeaderToggleButton
        onPress={onPress}
        tooltipLabel={label}
        tooltipKeys={NO_SHORTCUT}
        tooltipSide="bottom"
        style={style}
        testID={testID}
        nativeID={nativeID}
        accessible
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={accessibilityState}
      >
        <Icon name="close" />
      </HeaderToggleButton>
    </IconButtonChromeProvider>
  );
}
