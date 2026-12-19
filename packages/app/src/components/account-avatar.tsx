import { useMemo } from "react";
import { Image, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { deriveIdentityColorName, identityColor } from "@/styles/identity-colors";

const DEFAULT_SIZE = 20;
const INITIAL_FONT_RATIO = 0.55;

/** The one uppercase character that stands for an account, or "?" when it has no name yet. */
export function accountAvatarInitial(label: string): string {
  const first = Array.from(label.trim())[0];
  return first ? Array.from(first.toUpperCase())[0] : "?";
}

/**
 * A daemon account's picture: its image, or a circle in the account's identity color carrying its
 * initial. The color comes from the account id, so renaming an account never recolors it.
 */
export function AccountAvatar({
  accountId,
  label,
  imageUri,
  size = DEFAULT_SIZE,
  testID,
}: {
  accountId: string;
  label: string;
  imageUri?: string | null;
  size?: number;
  testID?: string;
}) {
  const box = useMemo(() => ({ width: size, height: size }), [size]);
  const fill = useMemo(
    () => [
      box,
      styles.circle,
      { backgroundColor: identityColor(deriveIdentityColorName(accountId)) },
    ],
    [accountId, box],
  );
  const initialStyle = useMemo(
    () => [styles.initial, { fontSize: Math.round(size * INITIAL_FONT_RATIO) }],
    [size],
  );
  const imageStyle = useMemo(() => [box, styles.circle], [box]);
  const imageSource = useMemo(() => (imageUri ? { uri: imageUri } : undefined), [imageUri]);

  if (imageUri) {
    return (
      <Image
        source={imageSource}
        style={imageStyle}
        accessibilityIgnoresInvertColors
        testID={testID}
      />
    );
  }
  return (
    <View style={fill} testID={testID}>
      <Text style={initialStyle} numberOfLines={1}>
        {accountAvatarInitial(label)}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  circle: {
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
  initial: {
    color: "#ffffff",
    fontWeight: theme.fontWeight.medium,
    // The glyph is centered optically; a line box taller than the circle would push it down.
    includeFontPadding: false,
  },
}));
