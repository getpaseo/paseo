import { View, Text, Pressable, type PressableStateCallbackType } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import X from "lucide-react-native/icons/x";
import ArrowUp from "lucide-react-native/icons/arrow-up";
import RefreshCcw from "lucide-react-native/icons/refresh-ccw";
import Download from "lucide-react-native/icons/download";
import Pencil from "lucide-react-native/icons/pencil";
import { useTranslation } from "react-i18next";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { FOOTER_HEIGHT } from "@/constants/layout";
import { awaitsDictationDecision, type DictationStatus } from "@/hooks/use-dictation";
import type { Theme } from "@/styles/theme";
import { VolumeMeter } from "./volume-meter";

interface DictationOverlayProps {
  volume: number;
  duration: number;
  status: DictationStatus;
  onCancel: () => void;
  onAccept: () => void;
  onAcceptAndSend: () => void;
  onRetry: () => void;
  onSaveRecording?: () => void;
  onDiscard: () => void;
}

type AccentPressableState = PressableStateCallbackType & { hovered?: boolean };

function formatDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
}

/**
 * Fills the composer while a recording is captured, transcribed or waiting on a decision. It holds
 * controls only, at one size. `useDictationWithToasts` says what went wrong.
 */
export function DictationOverlay({
  volume,
  duration,
  status,
  onCancel,
  onAccept,
  onAcceptAndSend,
  onRetry,
  onSaveRecording,
  onDiscard,
}: DictationOverlayProps) {
  const { t } = useTranslation();
  const awaitsDecision = awaitsDictationDecision(status);

  if (status.kind === "idle") {
    return null;
  }

  return (
    <View testID="dictation-bar" style={styles.container}>
      <Pressable
        onPress={awaitsDecision ? onDiscard : onCancel}
        accessibilityRole="button"
        accessibilityLabel={t(
          awaitsDecision ? "message.dictation.discard" : "message.dictation.cancel",
        )}
        style={[styles.button, styles.cancelButton]}
      >
        <ThemedX uniProps={onAccentIconMapping} strokeWidth={2.5} />
      </Pressable>

      <View style={styles.center}>
        <View style={styles.meterSlot}>
          <ThemedVolumeMeter
            uniProps={onAccentColorMapping}
            volume={volume}
            isMuted={status.kind !== "recording"}
            orientation="horizontal"
          />
        </View>
        <Text style={styles.timer}>{formatDuration(duration)}</Text>
      </View>

      <View style={styles.actions}>
        <DictationActions
          status={status}
          onAccept={onAccept}
          onAcceptAndSend={onAcceptAndSend}
          onRetry={onRetry}
          onSaveRecording={onSaveRecording}
        />
      </View>
    </View>
  );
}

function SecondaryAccentButton({
  onPress,
  accessibilityLabel,
  Icon,
}: {
  onPress: () => void;
  accessibilityLabel: string;
  Icon: typeof ThemedDownload | typeof ThemedPencil;
}) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      style={styles.button}
    >
      {({ hovered, pressed }: AccentPressableState) => (
        <>
          <View
            style={[
              styles.secondaryFill,
              hovered && styles.secondaryFillHovered,
              pressed && styles.secondaryFillPressed,
            ]}
          />
          <Icon uniProps={onAccentIconMapping} strokeWidth={2.5} />
        </>
      )}
    </Pressable>
  );
}

function DictationActions({
  status,
  onAccept,
  onAcceptAndSend,
  onRetry,
  onSaveRecording,
}: Pick<
  DictationOverlayProps,
  "status" | "onAccept" | "onAcceptAndSend" | "onRetry" | "onSaveRecording"
>) {
  const { t } = useTranslation();

  if (status.kind === "uploading") {
    return (
      <>
        {onSaveRecording ? (
          <SecondaryAccentButton
            onPress={onSaveRecording}
            accessibilityLabel={t("message.dictation.saveRecording")}
            Icon={ThemedDownload}
          />
        ) : null}
        <View style={styles.button}>
          <ThemedLoadingSpinner uniProps={onAccentColorMapping} size="small" />
        </View>
      </>
    );
  }
  if (awaitsDictationDecision(status)) {
    return (
      <>
        {onSaveRecording ? (
          <SecondaryAccentButton
            onPress={onSaveRecording}
            accessibilityLabel={t("message.dictation.saveRecording")}
            Icon={ThemedDownload}
          />
        ) : null}
        <Pressable
          onPress={onRetry}
          accessibilityRole="button"
          accessibilityLabel={t("message.dictation.retry")}
          style={[styles.button, styles.primaryButton]}
        >
          <ThemedRefreshCcw uniProps={accentIconMapping} strokeWidth={2.5} />
        </Pressable>
      </>
    );
  }
  return (
    <>
      <SecondaryAccentButton
        onPress={onAccept}
        accessibilityLabel={t("message.dictation.insert")}
        Icon={ThemedPencil}
      />
      <Pressable
        onPress={onAcceptAndSend}
        accessibilityRole="button"
        accessibilityLabel={t("message.dictation.insertAndSend")}
        style={[styles.button, styles.primaryButton]}
      >
        <ThemedArrowUp uniProps={accentIconMapping} strokeWidth={2.5} />
      </Pressable>
    </>
  );
}

const ThemedX = withUnistyles(X);
const ThemedArrowUp = withUnistyles(ArrowUp);
const ThemedDownload = withUnistyles(Download);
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
/** The dots grow with volume. A fixed slot keeps the timer still. */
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
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[4],
  },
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
  secondaryFillHovered: {
    opacity: 0.35,
  },
  secondaryFillPressed: {
    opacity: 0.45,
  },
}));
