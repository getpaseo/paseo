import type { ComponentType, ReactElement } from "react";
import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { identityTint, type IdentityColorName } from "@/styles/identity-colors";
import type { Theme } from "@/styles/theme";
import { identityIconColorMapping } from "./icon-color";

export type IdentityIconBadgeSize = "sm" | "md" | "lg";

type IconComponent = ComponentType<{ size?: number; color?: string }>;
type ThemedIconComponent = ComponentType<{
  size?: number;
  uniProps?: (theme: Theme) => { color: string };
}>;

const GLYPH_SIZES: Record<IdentityIconBadgeSize, number> = {
  sm: 12,
  md: 14,
  lg: 18,
};

// Wrap each icon component once at module scope so `withUnistyles` preserves identity across renders.
const themedIcons = new WeakMap<IconComponent, ThemedIconComponent>();

function getThemedIcon(Icon: IconComponent): ThemedIconComponent {
  let wrapped = themedIcons.get(Icon);
  if (!wrapped) {
    wrapped = withUnistyles(Icon) as ThemedIconComponent;
    themedIcons.set(Icon, wrapped);
  }
  return wrapped;
}

/**
 * Standardized tinted circular icon badge for identity-colored items (profiles, hosts, labels).
 *
 * Uses `identityTint` (12% light / 16% dark translucent hue) behind `identityForeground` ink,
 * matching the tint formula of `StatusBadge` and sidebar `WorkspaceLabelChip`. When `color` is
 * `null`, falls back to a neutral translucent ground (`interactionHighlight`) with muted ink so
 * uncolored defaults sit at the same visual weight as colored peers.
 */
export function IdentityIconBadge({
  icon,
  color,
  size = "md",
  testID,
}: {
  icon: IconComponent;
  color: IdentityColorName | null;
  size?: IdentityIconBadgeSize;
  testID?: string;
}): ReactElement {
  const ThemedIcon = getThemedIcon(icon);
  return (
    <View style={[styles.badge, sizeStyle(size), groundStyle(color)]} testID={testID}>
      <ThemedIcon size={GLYPH_SIZES[size]} uniProps={identityIconColorMapping(color)} />
    </View>
  );
}

function sizeStyle(size: IdentityIconBadgeSize) {
  switch (size) {
    case "sm":
      return styles.sizeSm;
    case "md":
      return styles.sizeMd;
    case "lg":
      return styles.sizeLg;
  }
}

// Read registered styles inside render rather than a module-level map — see docs/unistyles.md.
function groundStyle(color: IdentityColorName | null) {
  switch (color) {
    case null:
      return styles.groundNeutral;
    case "violet":
      return styles.groundViolet;
    case "sky":
      return styles.groundSky;
    case "emerald":
      return styles.groundEmerald;
    case "orange":
      return styles.groundOrange;
    case "pink":
      return styles.groundPink;
    case "indigo":
      return styles.groundIndigo;
    case "teal":
      return styles.groundTeal;
    case "red":
      return styles.groundRed;
    case "amber":
      return styles.groundAmber;
    case "blue":
      return styles.groundBlue;
  }
}

const styles = StyleSheet.create((theme) => ({
  badge: {
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  sizeSm: {
    width: 20,
    height: 20,
  },
  sizeMd: {
    width: 24,
    height: 24,
  },
  sizeLg: {
    width: 32,
    height: 32,
  },
  groundNeutral: {
    backgroundColor: theme.colors.interactionHighlight,
  },
  groundViolet: { backgroundColor: identityTint("violet", theme.colorScheme) },
  groundSky: { backgroundColor: identityTint("sky", theme.colorScheme) },
  groundEmerald: { backgroundColor: identityTint("emerald", theme.colorScheme) },
  groundOrange: { backgroundColor: identityTint("orange", theme.colorScheme) },
  groundPink: { backgroundColor: identityTint("pink", theme.colorScheme) },
  groundIndigo: { backgroundColor: identityTint("indigo", theme.colorScheme) },
  groundTeal: { backgroundColor: identityTint("teal", theme.colorScheme) },
  groundRed: { backgroundColor: identityTint("red", theme.colorScheme) },
  groundAmber: { backgroundColor: identityTint("amber", theme.colorScheme) },
  groundBlue: { backgroundColor: identityTint("blue", theme.colorScheme) },
}));
