import X from "lucide-react-native/icons/x";
import type { StyleProp, ViewStyle } from "react-native";
import { withUnistyles } from "react-native-unistyles";
import { HeaderToggleButton } from "@/components/headers/header-toggle-button";
import {
  iconButtonChromeGlyphSize,
  mutedIconColorMapping,
  useIconButtonChromeColorMapping,
} from "@/components/ui/icon-button-chrome";
import { ToolbarPill } from "@/components/ui/toolbar-chrome";
import type { ShortcutKey } from "@/utils/format-shortcut";

const ThemedX = withUnistyles(X);
const NO_SHORTCUT: ShortcutKey[] = [];

interface SidebarCloseButtonProps {
  label: string;
  onPress: () => void;
  testID: string;
  nativeID?: string;
  accessibilityState?: { expanded: boolean };
  style?: StyleProp<ViewStyle>;
}

function SidebarCloseGlyph() {
  const colorMapping = useIconButtonChromeColorMapping(mutedIconColorMapping);
  return <ThemedX size={iconButtonChromeGlyphSize("large")} uniProps={colorMapping} />;
}

/**
 * The X that closes a compact sidebar overlay. Uses `ToolbarPill` so touch devices show a 48pt
 * pill while pointer devices keep a bare circular icon.
 */
export function SidebarCloseButton({
  label,
  onPress,
  testID,
  nativeID,
  accessibilityState,
  style,
}: SidebarCloseButtonProps) {
  return (
    <ToolbarPill floating={false}>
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
        <SidebarCloseGlyph />
      </HeaderToggleButton>
    </ToolbarPill>
  );
}
