import type { ReactNode } from "react";
import { Text, View, type PressableStateCallbackType } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { PressHighlight } from "@/components/ui/press-highlight";
import type { DictationStatus } from "@/dictation";
import type { Theme } from "@/styles/theme";
import { VolumeMeter } from "./volume-meter";

/** `regular` fills the composer. `compact` floats over other screens. */
export type DictationControlSize = "regular" | "compact";

type AccentPressableState = PressableStateCallbackType & { hovered?: boolean };

export const DICTATION_BUTTON_SIZE = { regular: 44, compact: 36 } as const;
/** The dots grow with volume. A fixed slot keeps the timer still. */
const METER_WIDTH = 40;

function formatDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
}

/** The dots and the timer. The dots hold still unless the microphone is capturing. */
export function DictationReadout({
  status,
  volume,
  duration,
  size,
}: {
  status: DictationStatus;
  volume: number;
  duration: number;
  size: DictationControlSize;
}) {
  return (
    <>
      <View style={styles.meterSlot}>
        <ThemedVolumeMeter
          uniProps={onAccentColorMapping}
          volume={volume}
          isMuted={status.kind !== "recording"}
          orientation="horizontal"
          variant={size === "compact" ? "compact" : "default"}
        />
      </View>
      <Text
        maxFontSizeMultiplier={1.15}
        style={[styles.timer, size === "compact" && styles.timerCompact]}
      >
        {formatDuration(duration)}
      </Text>
    </>
  );
}

/** A round button on the accent surface. `dim` cancels, `soft` is secondary and `solid` is primary. */
export function DictationButton({
  tone,
  size,
  accessibilityLabel,
  onPress,
  children,
}: {
  tone: "dim" | "soft" | "solid";
  size: DictationControlSize;
  accessibilityLabel: string;
  onPress: () => void;
  children: ReactNode;
}) {
  return (
    <PressHighlight
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      hitSlop={size === "compact" ? COMPACT_HIT_SLOP : undefined}
      style={size === "compact" ? styles.buttonCompact : styles.button}
    >
      {({ hovered, pressed }: AccentPressableState) => (
        <>
          <View
            style={[
              styles.fill,
              tone === "dim" && styles.dimFill,
              tone === "dim" && hovered && styles.dimFillHovered,
              tone === "dim" && pressed && styles.dimFillPressed,
              tone === "soft" && styles.softFill,
              tone === "soft" && hovered && styles.softFillHovered,
              tone === "soft" && pressed && styles.softFillPressed,
              tone === "solid" && hovered && styles.solidFillHovered,
              tone === "solid" && pressed && styles.solidFillPressed,
            ]}
          />
          {/* On web the absolute fill paints over an unpositioned icon. A View is positioned. */}
          <View>{children}</View>
        </>
      )}
    </PressHighlight>
  );
}

/** Takes the place of a button while the recording is transcribed. */
export function DictationSpinner({ size }: { size: DictationControlSize }) {
  return (
    <View style={size === "compact" ? styles.buttonCompact : styles.button}>
      <ThemedLoadingSpinner uniProps={onAccentColorMapping} size="small" />
    </View>
  );
}

const COMPACT_HIT_SLOP = { top: 4, bottom: 4, left: 2, right: 2 };

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const ThemedVolumeMeter = withUnistyles(VolumeMeter);

const onAccentColorMapping = (theme: Theme) => ({ color: theme.colors.accentForeground });

const styles = StyleSheet.create((theme) => ({
  meterSlot: {
    width: METER_WIDTH,
    alignItems: "center",
  },
  timer: {
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
    fontVariant: ["tabular-nums"],
    color: theme.colors.accentForeground,
  },
  timerCompact: {
    fontSize: theme.fontSize.base,
  },
  button: {
    width: DICTATION_BUTTON_SIZE.regular,
    height: DICTATION_BUTTON_SIZE.regular,
    alignItems: "center",
    justifyContent: "center",
  },
  buttonCompact: {
    width: DICTATION_BUTTON_SIZE.compact,
    height: DICTATION_BUTTON_SIZE.compact,
    alignItems: "center",
    justifyContent: "center",
  },
  // A layer with opacity, because theme colors are CSS variables on web and cannot take an alpha.
  fill: {
    position: "absolute",
    inset: 0,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accentForeground,
  },
  dimFill: {
    backgroundColor: "#000000",
    opacity: 0.15,
  },
  dimFillHovered: {
    opacity: 0.25,
  },
  dimFillPressed: {
    opacity: 0.35,
  },
  softFill: {
    opacity: 0.25,
  },
  softFillHovered: {
    opacity: 0.35,
  },
  softFillPressed: {
    opacity: 0.45,
  },
  solidFillHovered: {
    opacity: 0.9,
  },
  solidFillPressed: {
    opacity: 0.8,
  },
}));
