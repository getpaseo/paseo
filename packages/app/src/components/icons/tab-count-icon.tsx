import { useMemo } from "react";
import { StyleSheet, Text, View } from "react-native";
import Svg, { Rect } from "react-native-svg";
import { useIconStrokeWidth } from "@/components/ui/icon-stroke";
import { FONT_WEIGHT } from "@/styles/theme";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";

const MAX_DISPLAY_TAB_COUNT = 99;

// Exact Lucide square outline geometry (matches PanelRight: viewBox 0 0 24 24, rect 3,3 18x18 rx=2).
const ICON_VIEW_BOX = "0 0 24 24";
const FRAME_RECT = { x: 3, y: 3, width: 18, height: 18, rx: 2 } as const;

export function formatTabCount(count: number): string {
  const normalized = Math.max(0, Math.trunc(Number.isFinite(count) ? count : 0));
  return normalized > MAX_DISPLAY_TAB_COUNT ? `${MAX_DISPLAY_TAB_COUNT}+` : String(normalized);
}

/**
 * Scales the count label proportionally to the icon box so 1-digit (`1`), 2-digit (`12`), and
 * overflow (`99+`) counts sit optically centered inside the `18×18` inner frame across `16px`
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
 * Rounded-square tab-count icon whose outer `<Svg>` + `<Rect>` geometry matches Lucide's
 * `PanelRight` (`viewBox="0 0 24 24"`, `x=3 y=3 width=18 height=18 rx=2`) on exact size, stroke
 * width, corner roundness, and color across iOS, Android, Web, Electron, and GPUI.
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
  const inheritedStrokeWidth = useIconStrokeWidth();
  const resolvedStrokeWidth = strokeWidth ?? inheritedStrokeWidth;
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
      <Svg
        width={size}
        height={size}
        viewBox={ICON_VIEW_BOX}
        fill="none"
        stroke={color}
        strokeWidth={resolvedStrokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <Rect
          x={FRAME_RECT.x}
          y={FRAME_RECT.y}
          width={FRAME_RECT.width}
          height={FRAME_RECT.height}
          rx={FRAME_RECT.rx}
          fill="none"
          stroke={color}
          strokeWidth={resolvedStrokeWidth}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </Svg>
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
