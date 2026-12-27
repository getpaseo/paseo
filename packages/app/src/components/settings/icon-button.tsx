import type { ComponentType, ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { bySizing } from "@/components/ui/control-geometry";
import {
  iconButtonChromeGlyphSize,
  iconButtonChromeHang,
} from "@/components/ui/icon-button-chrome";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { useIsCompactFormFactor } from "@/constants/layout";
import { SPACING } from "@/styles/theme";

export type SettingsIcon = ComponentType<{ size: number; color: string }>;

/** What a button's frame leaves between itself and the card's edge, on a heading or in a row. */
export const SETTINGS_ICON_BUTTON_INSET = { touch: 0, pointer: SPACING[2] };

/**
 * An icon-only action in Settings: closing a page, adding to a list, refreshing a section. It goes
 * in a `SettingsIconButtons`.
 */
export function SettingsIconButton({
  icon,
  label,
  onPress,
  disabled = false,
  busy = false,
  testID,
}: {
  icon: SettingsIcon;
  /** Names the button for assistive tech and the tooltip. */
  label: string;
  onPress: () => void;
  disabled?: boolean;
  /** The action is running. A spinner takes the icon's place and the button cannot be pressed. */
  busy?: boolean;
  testID?: string;
}) {
  const isCompact = useIsCompactFormFactor();
  return (
    <ToolbarButton
      size="large"
      compact={isCompact}
      label={label}
      onPress={onPress}
      disabled={disabled || busy}
      testID={testID}
    >
      <ThemedGlyph
        icon={icon}
        busy={busy}
        size={iconButtonChromeGlyphSize("large", isCompact)}
        uniProps={mutedIconColorMapping}
      />
    </ToolbarButton>
  );
}

function Glyph({
  icon: Icon,
  busy,
  size,
  color,
}: {
  icon: SettingsIcon;
  busy: boolean;
  size: number;
  color: string;
}) {
  if (busy) return <LoadingSpinner size={size} color={color} />;
  return <Icon size={size} color={color} />;
}

const ThemedGlyph = withUnistyles(Glyph);

/**
 * The icon buttons at the end of a page's title or a section's heading. Every one ends on the same
 * rail inside the card's edge, and their hitboxes hang above and below the line they sit on.
 */
export function SettingsIconButtons({ children }: { children: ReactNode }) {
  return <View style={styles.buttons}>{children}</View>;
}

const styles = StyleSheet.create((theme) => ({
  buttons: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    marginVertical: iconButtonChromeHang("large"),
    marginRight: bySizing(SETTINGS_ICON_BUTTON_INSET),
  },
}));
