import Pencil from "lucide-react-native/icons/pencil";
import { createContext, useContext, useMemo } from "react";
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
const REACH_TOP = 14;
function touchReach(rowGap: number) {
  const left = rowGap + HANG;
  return {
    top: REACH_TOP,
    bottom: TOUCH_TARGET - FRAME - REACH_TOP,
    left,
    right: TOUCH_TARGET - FRAME - left,
  } satisfies Insets;
}

const RowGapContext = createContext<number>(TITLE_GAP);
/** Given by a title row whose gap is not `TITLE_GAP`, around the `TitleEditButton` it holds. */
export const TitleRowGap = RowGapContext.Provider;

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
  const rowGap = useContext(RowGapContext);
  const { reach, targetStyle, reachStyle } = useMemo(() => {
    const insets = touchReach(rowGap);
    return {
      reach: insets,
      // Keeps the room the target takes past the glyph, so nothing after the pencil sits on it.
      targetStyle: [styles.touchButton, { marginRight: insets.right - rowGap }],
      reachStyle: [
        styles.touchReach,
        { top: -insets.top, bottom: -insets.bottom, left: -insets.left, right: -insets.right },
      ],
    };
  }, [rowGap]);
  return (
    <ToolbarButton
      size={touch ? "small" : "large"}
      label={label}
      onPress={onPress}
      disabled={disabled}
      testID={testID}
      // Native presses by the slop; web ignores it and presses by the child below.
      hitSlop={touch ? reach : undefined}
      style={touch ? targetStyle : styles.button}
    >
      <ThemedPencil
        size={touch ? ICON_SIZE.sm : iconButtonChromeGlyphSize("large")}
        uniProps={mutedIconColorMapping}
      />
      {touch ? <View style={reachStyle} /> : null}
    </ToolbarButton>
  );
}

const ThemedPencil = withUnistyles(Pencil);

const styles = StyleSheet.create(() => ({
  button: {
    margin: iconButtonChromeHang("large"),
  },
  touchButton: {
    width: FRAME,
    height: FRAME,
    margin: HANG,
  },
  touchReach: {
    position: "absolute",
  },
}));
