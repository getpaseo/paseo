import { View, Text, Pressable } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import X from "lucide-react-native/icons/x";
import ArrowUp from "lucide-react-native/icons/arrow-up";
import RefreshCcw from "lucide-react-native/icons/refresh-ccw";
import Pencil from "lucide-react-native/icons/pencil";
import { useTranslation } from "react-i18next";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { FOOTER_HEIGHT } from "@/constants/layout";
import type { TransportState } from "@/dictation";
import { awaitsDictationDecision, type DictationStatus } from "@/hooks/use-dictation";
import type { Theme } from "@/styles/theme";
import { resolveDictationMessage } from "./dictation-message";
import { VolumeMeter } from "./volume-meter";

interface DictationOverlayProps {
  volume: number;
  duration: number;
  status: DictationStatus;
  transportState: TransportState;
  onCancel: () => void;
  onAccept: () => void;
  onAcceptAndSend: () => void;
  onRetry: () => void;
  onDiscard: () => void;
}

function formatDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
}

/** Fills the composer while a recording is captured, transcribed or waiting on a decision. */
export function DictationOverlay({
  volume,
  duration,
  status,
  transportState,
  onCancel,
  onAccept,
  onAcceptAndSend,
  onRetry,
  onDiscard,
}: DictationOverlayProps) {
  const { t } = useTranslation();
  const awaitsDecision = awaitsDictationDecision(status);
  const hasAudio = !(status.kind === "empty" && status.reason === "no-audio");
  const isCapturing = status.kind === "recording";
  const message = resolveDictationMessage(t, { status, transportState });

  if (status.kind === "idle") {
    return null;
  }

  return (
    <View style={styles.container}>
      <Pressable
        onPress={awaitsDecision ? onDiscard : onCancel}
        accessibilityRole="button"
        accessibilityLabel={t(
          awaitsDecision ? "message.dictation.discard" : "message.dictation.cancel",
        )}
        style={cancelButtonStyle}
      >
        <ThemedX uniProps={onAccentIconMapping} strokeWidth={2.5} />
      </Pressable>

      <View style={styles.center}>
        {hasAudio ? (
          <View style={styles.meterRow}>
            <View style={isCapturing ? styles.meterSlot : closedMeterSlotStyle}>
              <ThemedVolumeMeter
                uniProps={onAccentColorMapping}
                volume={volume}
                isMuted={!isCapturing}
                orientation="horizontal"
                variant={message ? "compact" : "default"}
              />
            </View>
            <Text style={styles.timer}>{formatDuration(duration)}</Text>
          </View>
        ) : null}
        {message ? (
          <Text
            testID="dictation-message"
            numberOfLines={isCapturing ? 2 : 3}
            accessibilityLiveRegion="polite"
            style={styles.message}
          >
            {message}
          </Text>
        ) : null}
      </View>

      {hasAudio ? (
        <View style={styles.actions}>
          <DictationActions
            status={status}
            onAccept={onAccept}
            onAcceptAndSend={onAcceptAndSend}
            onRetry={onRetry}
          />
        </View>
      ) : null}
    </View>
  );
}

function DictationActions({
  status,
  onAccept,
  onAcceptAndSend,
  onRetry,
}: Pick<DictationOverlayProps, "status" | "onAccept" | "onAcceptAndSend" | "onRetry">) {
  const { t } = useTranslation();

  if (status.kind === "uploading") {
    return (
      <View style={styles.button}>
        <ThemedLoadingSpinner uniProps={onAccentColorMapping} size="small" />
      </View>
    );
  }
  if (awaitsDictationDecision(status)) {
    return (
      <Pressable
        onPress={onRetry}
        accessibilityRole="button"
        accessibilityLabel={t("message.dictation.retry")}
        style={primaryButtonStyle}
      >
        <ThemedRefreshCcw uniProps={accentIconMapping} strokeWidth={2.5} />
      </Pressable>
    );
  }
  return (
    <>
      <Pressable
        onPress={onAccept}
        accessibilityRole="button"
        accessibilityLabel={t("message.dictation.insert")}
        style={styles.button}
      >
        <View style={styles.secondaryFill} />
        <ThemedPencil uniProps={onAccentIconMapping} strokeWidth={2.5} />
      </Pressable>
      <Pressable
        onPress={onAcceptAndSend}
        accessibilityRole="button"
        accessibilityLabel={t("message.dictation.insertAndSend")}
        style={primaryButtonStyle}
      >
        <ThemedArrowUp uniProps={accentIconMapping} strokeWidth={2.5} />
      </Pressable>
    </>
  );
}

const ThemedX = withUnistyles(X);
const ThemedArrowUp = withUnistyles(ArrowUp);
const ThemedPencil = withUnistyles(Pencil);
const ThemedRefreshCcw = withUnistyles(RefreshCcw);
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const ThemedVolumeMeter = withUnistyles(VolumeMeter);

const onAccentColorMapping = (theme: Theme) => ({ color: theme.colors.accentForeground });
const onAccentIconMapping = (theme: Theme) => ({
  color: theme.colors.accentForeground,
  size: theme.iconSize.lg,
});
const accentIconMapping = (theme: Theme) => ({
  color: theme.colors.accent,
  size: theme.iconSize.lg,
});

const BUTTON_SIZE = 44;
/** The meter's widest variant. Holding it keeps the timer still when the meter shrinks. */
const METER_WIDTH = 40;

const styles = StyleSheet.create((theme) => ({
  container: {
    flexDirection: "row",
    alignItems: "center",
    width: "100%",
    height: FOOTER_HEIGHT,
    borderRadius: theme.borderRadius["2xl"],
    paddingHorizontal: theme.spacing[4],
    backgroundColor: theme.colors.accent,
  },
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  meterRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[4],
  },
  meterSlot: {
    width: METER_WIDTH,
    alignItems: "center",
  },
  // Resting dots need only the timer's height. That leaves the bar room for a third message line.
  closedMeterSlot: {
    height: theme.fontSize.lg,
    justifyContent: "center",
  },
  timer: {
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
    fontVariant: ["tabular-nums"],
    color: theme.colors.accentForeground,
  },
  message: {
    fontSize: theme.fontSize.sm,
    textAlign: "center",
    paddingHorizontal: theme.spacing[2],
    color: theme.colors.accentForeground,
  },
  // Room for both buttons in every state, so the timer stays centered on the same point.
  actions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
    width: BUTTON_SIZE * 2 + theme.spacing[2],
  },
  button: {
    width: BUTTON_SIZE,
    height: BUTTON_SIZE,
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
  },
  cancelButton: {
    backgroundColor: "rgba(0, 0, 0, 0.15)",
  },
  primaryButton: {
    backgroundColor: theme.colors.accentForeground,
  },
  // A layer with opacity, because theme colors are CSS variables on web and cannot take an alpha.
  secondaryFill: {
    position: "absolute",
    inset: 0,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accentForeground,
    opacity: 0.25,
  },
}));

const closedMeterSlotStyle = [styles.meterSlot, styles.closedMeterSlot];
const cancelButtonStyle = [styles.button, styles.cancelButton];
const primaryButtonStyle = [styles.button, styles.primaryButton];
