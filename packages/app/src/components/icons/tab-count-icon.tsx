import { useMemo } from "react";
import { StyleSheet, Text, View } from "react-native";
import Square from "lucide-react-native/icons/square";
import { FONT_WEIGHT } from "@/styles/theme";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";

const MAX_DISPLAY_TAB_COUNT = 99;

export function formatTabCount(count: number): string {
  const normalized = Math.max(0, Math.trunc(Number.isFinite(count) ? count : 0));
  return normalized > MAX_DISPLAY_TAB_COUNT ? `${MAX_DISPLAY_TAB_COUNT}+` : String(normalized);
}

/**
 * Scales the count label proportionally to the icon box so 1-digit (`1`), 2-digit (`12`), and
 * overflow (`99+`) counts sit optically centered inside Lucide's `18×18` inner frame across `16px`
 * pointer and `24pt` touch icon sizes without touching or clipping against the stroke.
 */
function resolveCountTypography(size: number, labelLength: number) {
  if (labelLength <= 1) {
    const fontSize = Math.round(size * 0.46);
    return { fontSize, lineHeight: fontSize, letterSpacing: 0 };
  }
  if (labelLength === 2) {
    const fontSize = Math.round(size * 0.4);
    return { fontSize, lineHeight: fontSize, letterSpacing: -0.3 };
  }
  const fontSize = Math.round(size * 0.32);
  return { fontSize, lineHeight: fontSize, letterSpacing: -0.5 };
}

export interface TabCountIconProps {
  count: number;
  size: number;
  color?: string;
  strokeWidth?: number;
}

/**
 * Rounded-square tab-count icon composed over Lucide's `Square` (`viewBox="0 0 24 24"`,
 * `<rect x=3 y=3 width=18 height=18 rx=2 />`) so its outer geometry, stroke weight (inherited from
 * `LucideProvider`), corner roundness, and color stay locked to adjacent Lucide icons such as
 * `PanelRight` across iOS, Android, Web, Electron, and GPUI.
 *
 * The count renders via centered React Native `<Text>` instead of SVG `<Text>` so digits stay
 * crisp and centered across CoreText, Skia, Web, and GPUI while keeping Android's `SvgBitmapCache`
 * active for the `<Rect>` frame and preserving readable text for accessibility/DOM queries.
 */
export function TabCountIcon({
  count,
  size,
  color = "currentColor",
  strokeWidth,
}: TabCountIconProps) {
  const label = formatTabCount(count);
  const typography = resolveCountTypography(size, label.length);

  const containerSizeStyle = useMemo(
    () => inlineUnistylesStyle({ width: size, height: size }),
    [size],
  );
  const labelStyle = useMemo(
    () =>
      inlineUnistylesStyle({
        color,
        fontSize: typography.fontSize,
        lineHeight: typography.lineHeight,
        letterSpacing: typography.letterSpacing,
      }),
    [color, typography.fontSize, typography.letterSpacing, typography.lineHeight],
  );

  return (
    <View style={[styles.container, containerSizeStyle]}>
      <Square size={size} color={color} strokeWidth={strokeWidth} />
      <View style={styles.labelOverlay}>
        <Text
          allowFontScaling={false}
          numberOfLines={1}
          selectable={false}
          style={[styles.label, labelStyle]}
        >
          {label}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    alignItems: "center",
    justifyContent: "center",
    position: "relative",
    pointerEvents: "none",
  },
  labelOverlay: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: "center",
    justifyContent: "center",
    pointerEvents: "none",
  },
  label: {
    includeFontPadding: false,
    textAlign: "center",
    textAlignVertical: "center",
    fontWeight: FONT_WEIGHT.semibold,
    fontVariant: ["tabular-nums"],
  },
});
