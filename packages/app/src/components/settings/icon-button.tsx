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
 * Where the button sits, which decides its size and how its hitbox hangs:
 * - `"heading"` (default): in the `SettingsIconButtons` of a page or section heading, which places it.
 * - `"beforeControl"`: before a row's control, such as a switch, which keeps the trailing rail.
 */
export type SettingsIconButtonPlacement = "heading" | "beforeControl";

type SettingsIconButtonProps = {
  icon: SettingsIcon;
  /** Names the button for assistive tech and the tooltip. */
  label: string;
  /** The action is running. A spinner takes the icon's place and the button cannot be pressed. */
  busy?: boolean;
  placement?: SettingsIconButtonPlacement;
  testID?: string;
} & (
  | { onPress: () => void; disabled?: boolean }
  /** Holds its place where there is nothing to act on. */
  | { onPress?: undefined; disabled: true }
);

/**
 * An icon-only action in Settings: closing a page, adding to a list, refreshing a section, opening
 * what is behind a row's switch.
 */
export function SettingsIconButton({
  icon,
  label,
  onPress,
  disabled = false,
  busy = false,
  placement = "heading",
  testID,
}: SettingsIconButtonProps) {
  const isCompact = useIsCompactFormFactor();
  const size = placement === "beforeControl" ? "small" : "large";
  return (
    <ToolbarButton
      size={size}
      compact={isCompact}
      label={label}
      onPress={onPress ?? ignorePress}
      disabled={disabled || busy}
      testID={testID}
      style={styles[placement]}
    >
      <ThemedGlyph
        icon={icon}
        busy={busy}
        size={iconButtonChromeGlyphSize(size, isCompact)}
        uniProps={mutedIconColorMapping}
      />
    </ToolbarButton>
  );
}

function ignorePress() {}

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
export function SettingsIconButtons({
  rail = "row",
  children,
}: {
  /**
   * What the last glyph lines up with: the controls of the rows below, or the card's own edge in a
   * header strip, whose title starts on the other one.
   */
  rail?: "row" | "card";
  children: ReactNode;
}) {
  return <View style={[styles.buttons, rail === "card" && styles.onCardEdge]}>{children}</View>;
}

const styles = StyleSheet.create((theme) => ({
  heading: {},
  beforeControl: {
    marginVertical: iconButtonChromeHang("small"),
  },
  buttons: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    marginVertical: iconButtonChromeHang("large"),
    marginRight: bySizing(SETTINGS_ICON_BUTTON_INSET),
  },
  onCardEdge: {
    marginRight: iconButtonChromeHang("large"),
  },
}));
