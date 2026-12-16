import type { ReactNode } from "react";
import { View } from "react-native";
import MoreVertical from "lucide-react-native/icons/ellipsis-vertical";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { DropdownMenu, DropdownMenuContent } from "@/components/ui/dropdown-menu";
import {
  iconButtonChromeGlyphSize,
  iconButtonChromeHang,
} from "@/components/ui/icon-button-chrome";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { useIsCompactFormFactor } from "@/constants/layout";

const ThemedMoreVertical = withUnistyles(MoreVertical);

// The hitbox is larger than the glyph. It hangs past the row so the dots sit on the card's
// trailing rail and the hitbox does not make the row taller.
const HANG = iconButtonChromeHang("small");

interface SettingsRowMenuProps {
  /** Names the menu for assistive tech and the tooltip, such as "Tunnel actions". */
  label: string;
  /** `DropdownMenuItem`s acting on the row. */
  children: ReactNode;
  disabled?: boolean;
  /**
   * The menu sits before the row's control, such as a switch, so the control keeps the trailing
   * rail. Its hitbox then hangs only above and below.
   */
  inline?: boolean;
  testID?: string;
}

/**
 * The kebab menu of a settings row, for actions on the row's subject. Place it last in the row's
 * trailing slot, after any button. On a row whose control is a switch, place it before the switch
 * with `inline`, so the switch lines up with the switches in the rows around it.
 */
export function SettingsRowMenu({
  label,
  children,
  disabled,
  inline = false,
  testID,
}: SettingsRowMenuProps) {
  const isCompact = useIsCompactFormFactor();
  return (
    <View style={inline ? styles.inlineTrigger : styles.trigger}>
      <DropdownMenu compactMode="sheet">
        <ToolbarButton
          kind="menu"
          label={label}
          compact={isCompact}
          disabled={disabled}
          testID={testID}
        >
          <ThemedMoreVertical
            size={iconButtonChromeGlyphSize("small", isCompact)}
            uniProps={mutedIconColorMapping}
          />
        </ToolbarButton>
        <DropdownMenuContent side="bottom" align="end" width={220}>
          {children}
        </DropdownMenuContent>
      </DropdownMenu>
    </View>
  );
}

const styles = StyleSheet.create({
  trigger: {
    marginRight: HANG,
    marginVertical: HANG,
  },
  inlineTrigger: {
    marginVertical: HANG,
  },
});
