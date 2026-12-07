import React, {
  createContext,
  useContext,
  useMemo,
  type ReactElement,
  type ReactNode,
} from "react";
import { Text, View, type StyleProp, type TextStyle, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useHardwareKeyboardPresent } from "@/keyboard";
import { normalizeDisplayChord } from "@/components/ui/normalize-display-chord";
import { formatShortcut, type ShortcutKey } from "@/utils/format-shortcut";
import { getShortcutOs } from "@/utils/shortcut-platform";

/**
 * What a badge sits on. A button with a filled background tells the badges
 * inside it, so they read in the button's foreground instead of neutral gray.
 */
export type ShortcutTone = "neutral" | "accent" | "destructive";

const ShortcutToneContext = createContext<ShortcutTone>("neutral");

export function ShortcutToneProvider({
  tone,
  children,
}: {
  tone: ShortcutTone;
  children: ReactNode;
}): ReactElement {
  return <ShortcutToneContext.Provider value={tone}>{children}</ShortcutToneContext.Provider>;
}

export function Shortcut({
  keys,
  chord,
  style,
  textStyle,
}: {
  keys?: ShortcutKey[];
  chord?: ShortcutKey[][];
  style?: StyleProp<ViewStyle>;
  textStyle?: StyleProp<TextStyle>;
}): ReactElement | null {
  const shortcutsAvailable = useHardwareKeyboardPresent();
  const tone = useContext(ShortcutToneContext);
  const displayChord = normalizeDisplayChord(chord, keys);
  const shortcutOs = getShortcutOs();

  const badgeStyle = useMemo(() => [styles.badge, style], [style]);
  const textCombinedStyle = useMemo(
    () => [
      styles.text,
      tone === "accent" && styles.textOnAccent,
      tone === "destructive" && styles.textOnDestructive,
      textStyle,
    ],
    [tone, textStyle],
  );
  const backgroundStyle = useMemo(
    () => [
      styles.badgeBackground,
      tone === "accent" && styles.badgeBackgroundOnAccent,
      tone === "destructive" && styles.badgeBackgroundOnDestructive,
    ],
    [tone],
  );
  const sequenceStyle = useMemo(() => [styles.sequence, style], [style]);

  if (!shortcutsAvailable) {
    return null;
  }

  const singleCombo = displayChord?.[0];
  // Render nothing, literally — an empty <View> would still consume the
  // parent's `gap` and leave a phantom slot where the badge used to be.
  if (!displayChord || !singleCombo) {
    return null;
  }

  if (displayChord.length === 1) {
    return (
      <View style={badgeStyle}>
        <View style={backgroundStyle} />
        <Text style={textCombinedStyle}>{formatShortcut(singleCombo, shortcutOs)}</Text>
      </View>
    );
  }

  return (
    <View style={sequenceStyle}>
      {displayChord.map(function (combo) {
        return (
          <View key={combo.join("+")} style={styles.badge}>
            <View style={backgroundStyle} />
            <Text style={textCombinedStyle}>{formatShortcut(combo, shortcutOs)}</Text>
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  badge: {
    position: "relative",
    paddingHorizontal: theme.spacing[1],
    paddingVertical: 2,
    borderRadius: theme.borderRadius.md,
    borderWidth: 0,
  },
  badgeBackground: {
    ...StyleSheet.absoluteFill,
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface3,
    opacity: theme.opacity[50],
  },
  badgeBackgroundOnAccent: {
    backgroundColor: theme.colors.accentForeground,
    opacity: 0.2,
  },
  badgeBackgroundOnDestructive: {
    backgroundColor: theme.colors.destructiveForeground,
    opacity: 0.2,
  },
  sequence: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: theme.spacing[1],
  },
  text: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
  },
  textOnAccent: {
    color: theme.colors.accentForeground,
  },
  textOnDestructive: {
    color: theme.colors.destructiveForeground,
  },
}));
