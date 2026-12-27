import { useCallback, useState, type ReactNode } from "react";
import { View, type ViewProps } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useOpenKebabMenuVisibility } from "@/components/ui/use-open-kebab-menu-visibility";
import { focusCameFromKeyboard } from "@/components/ui/focus-origin";
import { iconButtonChromeHang } from "@/components/ui/icon-button-chrome";
import { useShowsRowControlsWithoutHover } from "@/hooks/hover-reveal";
import { SettingsRowMenu } from "./row-menu";

const HANG = iconButtonChromeHang("small");

/** The actions on a row's subject, behind a ⋮ button. */
export interface SettingsRowHeaderMenu {
  /** Names the menu for assistive tech and the tooltip. */
  label: string;
  /** `DropdownMenuItem`s. */
  items: ReactNode;
  disabled?: boolean;
  testID?: string;
}

/**
 * Shared reveal rule for hover- and keyboard-revealed row controls (kebab, drag grip): shown
 * while the row is pointed at, holds keyboard focus, has its menu open, or on touch devices.
 */
export function useRowAffordanceVisibility(pointerOver: boolean): {
  shown: boolean;
  menuProps: { open: boolean; onOpenChange: (open: boolean) => void };
  onFocus: NonNullable<ViewProps["onFocus"]>;
  onBlur: NonNullable<ViewProps["onBlur"]>;
} {
  const shownWithoutHover = useShowsRowControlsWithoutHover();
  const [keyboardFocused, setKeyboardFocused] = useState(false);
  const { showKebab: shown, menuProps } = useOpenKebabMenuVisibility(
    pointerOver || keyboardFocused || shownWithoutHover,
  );
  const onFocus = useCallback<NonNullable<ViewProps["onFocus"]>>(
    (event) => setKeyboardFocused(focusCameFromKeyboard(event.target)),
    [],
  );
  const onBlur = useCallback(() => setKeyboardFocused(false), []);
  return { shown, menuProps, onFocus, onBlur };
}

/**
 * A row's menu button and the row handlers that reveal it. The button shows while the row is
 * pointed at or holds keyboard focus and while the menu is open, and always on a touch screen or
 * where a pointer cannot hover. Hidden, it keeps its place, so nothing in the row moves.
 */
export function useRowHeaderMenu(
  menu: SettingsRowHeaderMenu | undefined,
  pointerOver: boolean,
): {
  button: ReactNode;
  /** The row's controls are showing. */
  shown: boolean;
  onFocus: NonNullable<ViewProps["onFocus"]>;
  onBlur: NonNullable<ViewProps["onBlur"]>;
} {
  const { shown, menuProps, onFocus, onBlur } = useRowAffordanceVisibility(pointerOver);
  const button = menu ? (
    <View style={styles.slot}>
      <View style={shown ? styles.shown : styles.hidden} pointerEvents={shown ? "auto" : "none"}>
        <SettingsRowMenu
          label={menu.label}
          disabled={menu.disabled}
          testID={menu.testID}
          placement="beforeControl"
          {...menuProps}
        >
          {menu.items}
        </SettingsRowMenu>
      </View>
    </View>
  ) : null;
  return { button, shown, onFocus, onBlur };
}

const styles = StyleSheet.create((theme) => ({
  slot: {
    flexShrink: 0,
    marginRight: theme.spacing[3],
  },
  // The hitbox hangs past the glyph on each side, so the glyph takes the row's spacing and a
  // finger still gets the whole target.
  shown: {
    marginHorizontal: HANG,
  },
  hidden: {
    marginHorizontal: HANG,
    opacity: 0,
  },
}));
