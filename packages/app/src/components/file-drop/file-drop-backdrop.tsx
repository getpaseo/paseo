import { View, Text, StyleSheet as RNStyleSheet } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import Upload from "lucide-react-native/icons/upload";
import { useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { Theme } from "@/styles/theme";
import { useFileDropContext } from "./context";

const ThemedUpload = withUnistyles(Upload);
const primaryIconColorMapping = (theme: Theme) => ({ color: theme.colors.primary });

function DropBackdropContent() {
  const { t } = useTranslation();
  return (
    <>
      <View style={styles.backdrop} />
      <View style={styles.content}>
        <ThemedUpload size={32} uniProps={primaryIconColorMapping} />
        <Text style={styles.text}>{t("composer.attachments.dropFilesHere")}</Text>
      </View>
    </>
  );
}

/**
 * Drop overlay rendered by FileDropZone. Reads `isDragging` on the UI thread so the dim
 * only ever repaints the backdrop — never the surrounding tree.
 */
export function FileDropBackdrop() {
  const ctx = useFileDropContext();
  const isDragging = ctx?.isDragging;
  const suppressed = ctx?.suppressed;
  const hasSink = ctx?.hasSink;

  const animatedStyle = useAnimatedStyle(() => {
    const active = isDragging?.value && hasSink?.value && !suppressed?.value;
    return { opacity: withTiming(active ? 1 : 0, { duration: 150 }) };
  }, [isDragging, hasSink, suppressed]);

  const overlayStyle = useMemo(() => [positionStyles.overlay, animatedStyle], [animatedStyle]);

  if (!ctx) return null;

  // Animated.View keeps only plain-RN positioning; theme-dependent paint lives on the
  // non-animated children (applying themed Unistyles styles to an Animated.View crashes
  // on theme change — see docs/unistyles.md).
  return (
    <Animated.View style={overlayStyle} pointerEvents="none" testID="file-drop-backdrop">
      <DropBackdropContent />
    </Animated.View>
  );
}

export interface DropOverlayBackdropProps {
  /** Shows the full dim overlay with icon and label while hovering over the drop zone. */
  active: boolean;
  /** Shows a quiet inset border while a compatible drag is active outside this drop zone. */
  ready?: boolean;
  testID?: string;
}

/**
 * Drop overlay sharing FileDropBackdrop's visual language for in-app `@/dnd` drop zones.
 */
export function DropOverlayBackdrop({
  active,
  ready = false,
  testID = "drop-overlay-backdrop",
}: DropOverlayBackdropProps) {
  const activeValue = useSharedValue(active);

  useEffect(() => {
    activeValue.value = active;
  }, [active, activeValue]);

  const animatedStyle = useAnimatedStyle(
    () => ({ opacity: withTiming(activeValue.value ? 1 : 0, { duration: 150 }) }),
    [activeValue],
  );
  const overlayStyle = useMemo(() => [positionStyles.overlay, animatedStyle], [animatedStyle]);

  return (
    <>
      {ready && !active ? <View style={styles.readyRing} testID={`${testID}-ready`} /> : null}
      <Animated.View style={overlayStyle} testID={testID}>
        <DropBackdropContent />
      </Animated.View>
    </>
  );
}

const positionStyles = RNStyleSheet.create({
  overlay: {
    ...RNStyleSheet.absoluteFill,
    alignItems: "center",
    justifyContent: "center",
    pointerEvents: "none",
    zIndex: 1000,
  },
});

const styles = StyleSheet.create((theme) => ({
  backdrop: {
    ...StyleSheet.absoluteFill,
    backgroundColor: theme.colors.surface0,
    opacity: 0.7,
  },
  readyRing: {
    position: "absolute",
    top: theme.spacing[1],
    right: theme.spacing[1],
    bottom: theme.spacing[1],
    left: theme.spacing[1],
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.borderFocus,
    borderRadius: theme.borderRadius.md,
    pointerEvents: "none",
    zIndex: 999,
  },
  content: {
    alignItems: "center",
    gap: theme.spacing[2],
  },
  text: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
}));
