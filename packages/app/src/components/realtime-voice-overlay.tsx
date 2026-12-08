import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useCallback, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, ScrollView, View, useWindowDimensions } from "react-native";
import { StyleSheet, useUnistyles } from "react-native-unistyles";
import Mic from "lucide-react-native/icons/mic";
import MicOff from "lucide-react-native/icons/mic-off";
import Square from "lucide-react-native/icons/square";
import VolumeX from "lucide-react-native/icons/volume-x";
import { FOOTER_HEIGHT } from "@/constants/layout";
import { useVoiceCaptions, useVoiceTelemetry } from "@/contexts/voice-context";
import { AppearanceText as Text } from "@/appearance/text";
import { selectLiveCaptions } from "@/voice/gpt-transcript";
import { VolumeMeter } from "./volume-meter";

interface RealtimeVoiceOverlayProps {
  isMuted: boolean;
  isSwitching: boolean;
  onToggleMute: () => void;
  onStop: () => void;
  onInterrupt?: () => void;
  onCancelWork?: () => void;
}

const OVERLAY_BUTTON_SIZE = 44;
const OVERLAY_VERTICAL_PADDING = (FOOTER_HEIGHT - OVERLAY_BUTTON_SIZE) / 2;

export function RealtimeVoiceOverlay({
  isMuted,
  isSwitching,
  onToggleMute,
  onStop,
  onInterrupt,
  onCancelWork,
}: RealtimeVoiceOverlayProps) {
  const { theme } = useUnistyles();
  const { t } = useTranslation();
  const { volume, isSpeaking } = useVoiceTelemetry();
  const muteButtonStyle = useMemo(
    () => [
      styles.actionButton,
      styles.muteButton,
      isMuted ? styles.muteButtonMuted : undefined,
      isSwitching ? styles.buttonDisabled : undefined,
    ],
    [isMuted, isSwitching],
  );
  const stopButtonStyle = useMemo(
    () => [styles.actionButton, styles.stopButton, isSwitching ? styles.buttonDisabled : undefined],
    [isSwitching],
  );
  return (
    <View style={styles.container}>
      <View style={styles.meterContainer}>
        <VolumeMeter
          volume={volume}
          isMuted={isMuted}
          isSpeaking={isSpeaking}
          orientation="horizontal"
        />
      </View>

      <View style={styles.actionsContainer}>
        {onCancelWork && (
          <Pressable
            onPress={onCancelWork}
            disabled={isSwitching}
            accessibilityRole="button"
            accessibilityLabel={t("realtimeVoice.actions.cancelWork")}
            style={[styles.cancelWork, isSwitching && styles.buttonDisabled]}
          >
            <Text style={styles.cancelWorkText} numberOfLines={1}>
              {t("realtimeVoice.actions.cancelWork")}
            </Text>
          </Pressable>
        )}
        {onInterrupt && (
          <Pressable
            onPress={onInterrupt}
            disabled={isSwitching}
            accessibilityRole="button"
            accessibilityLabel={t("realtimeVoice.actions.interrupt")}
            style={styles.interruptButton}
          >
            <VolumeX size={theme.iconSize.lg} color={theme.colors.foreground} />
          </Pressable>
        )}
        <Pressable
          onPress={onToggleMute}
          disabled={isSwitching}
          accessibilityRole="button"
          accessibilityLabel={
            isMuted ? t("realtimeVoice.actions.unmute") : t("realtimeVoice.actions.mute")
          }
          style={muteButtonStyle}
        >
          {isMuted ? (
            <MicOff size={theme.iconSize.lg} color={theme.colors.palette.white} strokeWidth={2.5} />
          ) : (
            <Mic size={theme.iconSize.lg} color={theme.colors.foreground} strokeWidth={2.5} />
          )}
        </Pressable>

        <Pressable
          onPress={onStop}
          disabled={isSwitching}
          accessibilityRole="button"
          accessibilityLabel={t("realtimeVoice.actions.stop")}
          style={stopButtonStyle}
        >
          {isSwitching ? (
            <LoadingSpinner size="small" color={theme.colors.palette.white} />
          ) : (
            <Square
              size={theme.iconSize.lg}
              color={theme.colors.palette.white}
              fill={theme.colors.palette.white}
              strokeWidth={2.5}
            />
          )}
        </Pressable>
      </View>
    </View>
  );
}

export function LiveVoiceCaptions({ visible }: { visible: boolean }) {
  const captions = useVoiceCaptions();
  const visibleCaptions = useMemo(() => selectLiveCaptions(captions), [captions]);
  const { t } = useTranslation();
  const { height } = useWindowDimensions();
  const transcriptStyle = useMemo(
    () => [styles.captions, { maxHeight: Math.round(height * 0.34) }],
    [height],
  );
  const scroll = useRef<ScrollView>(null);
  const follow = useCallback(() => scroll.current?.scrollToEnd({ animated: false }), []);
  if (!visible || !visibleCaptions.length) return null;
  return (
    <ScrollView ref={scroll} onContentSizeChange={follow} style={transcriptStyle}>
      {visibleCaptions.map((caption) => (
        <Text key={caption.id} style={styles.caption}>
          <Text style={styles.captionSpeaker}>
            {caption.speaker === "user" ? t("realtimeVoice.captionYou") : "GPT"}
            {"  "}
          </Text>
          {caption.text.trim()}
        </Text>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flexDirection: "row",
    alignItems: "center",
    width: "100%",
    height: FOOTER_HEIGHT,
    borderRadius: theme.borderRadius["2xl"],
    justifyContent: "space-between",
    paddingHorizontal: theme.spacing[4],
    paddingVertical: OVERLAY_VERTICAL_PADDING,
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
  },
  captions: {
    marginBottom: theme.spacing[2],
    paddingHorizontal: theme.spacing[4],
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius.xl,
  },
  caption: {
    color: theme.colors.foreground,
    paddingVertical: theme.spacing[1],
  },
  captionSpeaker: {
    color: theme.colors.mutedForeground,
    fontWeight: "600",
  },
  meterContainer: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  actionsContainer: {
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  actionButton: {
    width: OVERLAY_BUTTON_SIZE,
    height: OVERLAY_BUTTON_SIZE,
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
  },
  cancelWork: {
    flexShrink: 1,
    minHeight: OVERLAY_BUTTON_SIZE,
    justifyContent: "center",
    paddingHorizontal: theme.spacing[2],
  },
  cancelWorkText: {
    color: theme.colors.foreground,
    fontWeight: "500",
  },
  interruptButton: {
    width: OVERLAY_BUTTON_SIZE,
    height: OVERLAY_BUTTON_SIZE,
    alignItems: "center",
    justifyContent: "center",
  },
  muteButton: {
    backgroundColor: theme.colors.surface0,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
  },
  muteButtonMuted: {
    backgroundColor: theme.colors.palette.red[600],
    borderColor: theme.colors.palette.red[800],
  },
  stopButton: {
    backgroundColor: theme.colors.palette.red[600],
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.palette.red[800],
  },
  buttonDisabled: {
    opacity: 0.5,
  },
}));
