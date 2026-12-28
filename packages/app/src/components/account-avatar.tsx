import { useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { ProjectIconImage } from "@/components/project-icon-image";
import { deriveIdentityColorName, identityColor } from "@/styles/identity-colors";

const DEFAULT_SIZE = 20;
const INITIAL_FONT_RATIO = 0.55;

/** The one uppercase character that stands for an account, or "?" when it has no name yet. */
export function accountAvatarInitial(label: string): string {
  const first = Array.from(label.trim())[0];
  return first ? Array.from(first.toUpperCase())[0] : "?";
}

interface AccountAvatarProps {
  accountId: string;
  label: string;
  size?: number;
  /** The account's own image. Without it, or when it cannot be drawn, the initial stands in. */
  imageUri?: string | null;
  testID?: string;
}

/**
 * A daemon account's mark: a circle with its initial. The circle's color comes from the account id, so renaming an account
 * never recolors it.
 */
export function AccountAvatar({
  accountId,
  label,
  size = DEFAULT_SIZE,
  imageUri,
  testID,
}: AccountAvatarProps) {
  const initial = useMemo(
    () => (
      <Text style={[styles.initial, { fontSize: Math.round(size * INITIAL_FONT_RATIO) }]}>
        {accountAvatarInitial(label)}
      </Text>
    ),
    [label, size],
  );
  return (
    <View
      style={[
        styles.circle,
        { width: size, height: size },
        { backgroundColor: identityColor(deriveIdentityColorName(accountId)) },
      ]}
      testID={testID}
    >
      {imageUri ? (
        <ProjectIconImage dataUri={imageUri} fallback={initial} style={styles.image} />
      ) : (
        initial
      )}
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
  image: {
    width: "100%",
    height: "100%",
  },
  initial: {
    color: theme.colors.palette.white,
    fontWeight: theme.fontWeight.medium,
    includeFontPadding: false,
  },
}));
