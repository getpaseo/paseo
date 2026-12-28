import Pencil from "lucide-react-native/icons/pencil";
import { View, type Insets } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  controlSizingForLayout,
  ICON_BUTTON_SIZES,
  TITLE_GAP,
  TOUCH_TARGET,
} from "@/components/ui/control-geometry";
import {
  iconButtonChromeGlyphSize,
  iconButtonChromeHang,
} from "@/components/ui/icon-button-chrome";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { useIsCompactFormFactor } from "@/constants/layout";
import { ICON_SIZE } from "@/styles/theme";

// Under a pointer it is the icon button of the rest of the title row. By touch the highlight stays
// smaller than the target, so it is clear of the name.
const FRAME = ICON_BUTTON_SIZES.small.pointer;
/** How far the frame reaches past the glyph, taken back so the button lays out as the glyph. */
const HANG = (ICON_SIZE.sm - FRAME) / 2;

// Touch widens the target without widening the highlight, and only into empty space: it starts
// where the name ends, and what a header draws after the title, such as a status line's text or a
// sheet's drag handle, is painted over it and keeps its own presses. Above the frame it takes no
// more than a drag handle leaves over a sheet's title.
const REACH_LEFT = TITLE_GAP + HANG;
const REACH_TOP = 14;
const TOUCH_REACH = {
  top: REACH_TOP,
  bottom: TOUCH_TARGET - FRAME - REACH_TOP,
  left: REACH_LEFT,
  right: TOUCH_TARGET - FRAME - REACH_LEFT,
} satisfies Insets;

/** The pencil after a title, which edits the thing the title names. */
export function TitleEditButton({
  label,
  onPress,
  disabled,
  testID,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  testID: string;
}) {
  const isCompact = useIsCompactFormFactor();
  const touch = controlSizingForLayout(isCompact) === "touch";
  return (
    <ToolbarButton
      size={touch ? "small" : "large"}
      label={label}
      onPress={onPress}
      disabled={disabled}
      testID={testID}
      // Native presses by the slop; web ignores it and presses by the child below.
      hitSlop={touch ? TOUCH_REACH : undefined}
      style={touch ? styles.touchButton : styles.button}
    >
      <ThemedPencil
        size={touch ? ICON_SIZE.sm : iconButtonChromeGlyphSize("large")}
        uniProps={mutedIconColorMapping}
      />
      {touch ? <View style={styles.touchReach} /> : null}
    </ToolbarButton>
  );
}

const ThemedPencil = withUnistyles(Pencil);

const styles = StyleSheet.create(() => ({
  button: {
    margin: iconButtonChromeHang("large"),
  },
  // Keeps the room the target takes past the glyph, so nothing after the pencil sits on it.
  touchButton: {
    width: FRAME,
    height: FRAME,
    margin: HANG,
    marginRight: TOUCH_REACH.right - TITLE_GAP,
  },
  touchReach: {
    position: "absolute",
    top: -TOUCH_REACH.top,
    bottom: -TOUCH_REACH.bottom,
    left: -TOUCH_REACH.left,
    right: -TOUCH_REACH.right,
  },
}));
