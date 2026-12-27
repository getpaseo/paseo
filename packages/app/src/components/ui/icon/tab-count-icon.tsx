import { useMemo } from "react";
import { Platform, StyleSheet, Text, View } from "react-native";
import { withUnistyles } from "react-native-unistyles";
import { FONT_WEIGHT } from "@/styles/theme";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { IconGlyph } from "./internal/icon-glyph";
import { useIconInkProps, type IconInkOptions } from "./internal/ink";
import { ICONS } from "./internal/registry";

const MAX_DISPLAY_TAB_COUNT = 99;

export function formatTabCount(count: number): string {
  const normalized = Math.max(0, Math.trunc(Number.isFinite(count) ? count : 0));
  return normalized > MAX_DISPLAY_TAB_COUNT ? `${MAX_DISPLAY_TAB_COUNT}+` : String(normalized);
}

/**
 * Scales the count label proportionally to the icon box so 1-digit (`1`), 2-digit (`12`), and
 * overflow (`99+`) counts sit optically centered inside the frame across `16px`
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

/**
 * The frame is the `tabs` glyph, so its box, corners and stroke stay locked to the icons beside it.
 * The count is React Native `<Text>` rather than SVG text: digits stay crisp and centred on every
 * renderer, Android keeps its bitmap cache for the frame, and the number is readable to
 * accessibility and DOM queries.
 */
function TabCountGlyph({ count, size, color }: { count: number; size: number; color: string }) {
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
        // iOS sits the baseline at the bottom of a line this tight, which lifts the digits off centre.
        // Its natural line height centres them.
        lineHeight: Platform.OS === "ios" ? undefined : typography.lineHeight,
        letterSpacing: typography.letterSpacing,
      }),
    [color, typography.fontSize, typography.letterSpacing, typography.lineHeight],
  );

  return (
    <View style={[styles.container, containerSizeStyle]}>
      <IconGlyph spec={ICONS.tabs} size={size} color={color} />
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

const ThemedTabCountGlyph = withUnistyles(TabCountGlyph);

/** The open tab count in a rounded square, sized and toned by the chrome around it like `Icon`. */
export function TabCountIcon({ count, ...ink }: IconInkOptions & { count: number }) {
  return <ThemedTabCountGlyph count={count} uniProps={useIconInkProps(ink)} />;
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
