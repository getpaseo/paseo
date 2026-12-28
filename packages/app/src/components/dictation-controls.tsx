import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import X from "lucide-react-native/icons/x";
import ArrowUp from "lucide-react-native/icons/arrow-up";
import RefreshCcw from "lucide-react-native/icons/refresh-ccw";
import Download from "lucide-react-native/icons/download";
import Pencil from "lucide-react-native/icons/pencil";
import { useTranslation } from "react-i18next";
import { FOOTER_HEIGHT } from "@/constants/layout";
import { awaitsDictationDecision, type DictationStatus } from "@/dictation";
import type { Theme } from "@/styles/theme";
import {
  DICTATION_BUTTON_SIZE,
  DictationButton,
  DictationReadout,
  DictationSpinner,
} from "./dictation-accent";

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

/**
 * Fills the composer while a recording is captured, transcribed or waiting on a decision. It holds
 * controls only, at one size. `DictationToasts` says what went wrong.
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
      <DictationButton
        tone="dim"
        size="regular"
        onPress={awaitsDecision ? onDiscard : onCancel}
        accessibilityLabel={t(
          awaitsDecision ? "message.dictation.discard" : "message.dictation.cancel",
        )}
      >
        <ThemedX uniProps={onAccentIconMapping} strokeWidth={2.5} />
      </DictationButton>

      <View style={styles.center}>
        <DictationReadout status={status} volume={volume} duration={duration} size="regular" />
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

  if (status.kind === "uploading" || awaitsDictationDecision(status)) {
    return (
      <>
        {onSaveRecording ? (
          <DictationButton
            tone="soft"
            size="regular"
            onPress={onSaveRecording}
            accessibilityLabel={t("message.dictation.saveRecording")}
          >
            <ThemedDownload uniProps={onAccentIconMapping} strokeWidth={2.5} />
          </DictationButton>
        ) : null}
        {status.kind === "uploading" ? (
          <DictationSpinner size="regular" />
        ) : (
          <DictationButton
            tone="solid"
            size="regular"
            onPress={onRetry}
            accessibilityLabel={t("message.dictation.retry")}
          >
            <ThemedRefreshCcw uniProps={accentIconMapping} strokeWidth={2.5} />
          </DictationButton>
        )}
      </>
    );
  }
  return (
    <>
      <DictationButton
        tone="soft"
        size="regular"
        onPress={onAccept}
        accessibilityLabel={t("message.dictation.insert")}
      >
        <ThemedPencil uniProps={onAccentIconMapping} strokeWidth={2.5} />
      </DictationButton>
      <DictationButton
        tone="solid"
        size="regular"
        onPress={onAcceptAndSend}
        accessibilityLabel={t("message.dictation.insertAndSend")}
      >
        <ThemedArrowUp uniProps={accentIconMapping} strokeWidth={2.5} />
      </DictationButton>
    </>
  );
}

const ThemedX = withUnistyles(X);
const ThemedArrowUp = withUnistyles(ArrowUp);
const ThemedDownload = withUnistyles(Download);
const ThemedPencil = withUnistyles(Pencil);
const ThemedRefreshCcw = withUnistyles(RefreshCcw);

const onAccentIconMapping = (theme: Theme) => ({
  color: theme.colors.accentForeground,
  size: theme.iconSize.lg,
});
const accentIconMapping = (theme: Theme) => ({
  color: theme.colors.accent,
  size: theme.iconSize.lg,
});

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
  // Room for both buttons in every state, so the timer stays centered on the same point.
  actions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
    width: DICTATION_BUTTON_SIZE.regular * 2 + theme.spacing[2],
  },
}));
