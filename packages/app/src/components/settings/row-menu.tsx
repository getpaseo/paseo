import type { ReactNode } from "react";
import { View } from "react-native";
import MoreVertical from "lucide-react-native/icons/ellipsis-vertical";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { DropdownMenu, DropdownMenuContent } from "@/components/ui/dropdown-menu";
import {
  iconButtonChromeGlyphSize,
  iconButtonChromeHang,
} from "@/components/ui/icon-button-chrome";
import { bySizing, CARD_ROW_PADDING } from "@/components/ui/control-geometry";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { useIsCompactFormFactor } from "@/constants/layout";
import { SETTINGS_CARD_BORDER_WIDTH } from "@/styles/settings";
import { SETTINGS_ICON_BUTTON_INSET } from "./icon-button";

const ThemedMoreVertical = withUnistyles(MoreVertical);

/** What a card's border and a row's padding put between the card's edge and the row's content. */
const ROW_INSET = SETTINGS_CARD_BORDER_WIDTH + CARD_ROW_PADDING;

/**
 * Where the menu sits, which decides its size and how its hitbox hangs:
 * - `"row"` (default): last in a card's row, on the rail of the icon buttons above the card.
 * - `"beforeControl"`: before the row's control, such as a switch, which keeps the trailing rail.
 * - `"heading"`: in the `SettingsIconButtons` of a page's header, which places it.
 */
export type SettingsRowMenuPlacement = "row" | "beforeControl" | "heading";

interface SettingsRowMenuProps {
  /** Names the menu for assistive tech and the tooltip, such as "Tunnel actions". */
  label: string;
  /** `DropdownMenuItem`s acting on the row. */
  children: ReactNode;
  disabled?: boolean;
  placement?: SettingsRowMenuPlacement;
  testID?: string;
  /** Holds the open state for a caller that must know it, such as one that hides the button. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

/**
 * The kebab menu of a settings row or page, for actions on its subject. In a row, place it last in
 * the trailing slot, after any button. A switch row takes its menu through `SettingsSwitch`'s `menu`.
 */
export function SettingsRowMenu({
  label,
  children,
  disabled,
  placement = "row",
  testID,
  open,
  onOpenChange,
}: SettingsRowMenuProps) {
  const isCompact = useIsCompactFormFactor();
  const size = placement === "beforeControl" ? "small" : "large";
  return (
    <View style={styles[placement]}>
      <DropdownMenu compactMode="sheet" open={open} onOpenChange={onOpenChange}>
        <ToolbarButton
          kind="menu"
          size={size}
          label={label}
          compact={isCompact}
          disabled={disabled}
          testID={testID}
        >
          <ThemedMoreVertical
            size={iconButtonChromeGlyphSize(size, isCompact)}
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
  row: {
    marginRight: bySizing({
      touch: SETTINGS_ICON_BUTTON_INSET.touch - ROW_INSET,
      pointer: SETTINGS_ICON_BUTTON_INSET.pointer - ROW_INSET,
    }),
    marginVertical: iconButtonChromeHang("large"),
  },
  beforeControl: {
    marginVertical: iconButtonChromeHang("small"),
  },
  heading: {},
});
