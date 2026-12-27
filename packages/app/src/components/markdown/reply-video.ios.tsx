import { PressHighlight } from "@/components/ui/press-highlight";
import { useEvent } from "expo";
import { File, Paths } from "expo-file-system";
import { VideoView, useVideoPlayer } from "expo-video";
import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import Play from "lucide-react-native/icons/play";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { ProgressBar } from "@/components/ui/progress-bar";
import { resolveAssistantImageSource } from "@/utils/assistant-image-source";
import { resolveMarkdownPreviewImageSource } from "./image-source";
import type { ReplyBodyProps } from "./reply-body";

const PlayIcon = withUnistyles(Play, (theme) => ({ color: theme.colors.foreground }));
const AUTO_PREVIEW_BYTES = 16 * 1024 * 1024;
let nextFile = 0;
const fullscreen = { enable: true };
function videoExtension(mimeType: string) {
  if (mimeType === "video/quicktime") return "mov";
  if (mimeType === "video/webm") return "webm";
  return "mp4";
}

type VideoState =
  | { kind: "pending"; percent?: number }
  | { kind: "confirm"; size: number }
  | { kind: "ready"; uri: string }
  | { kind: "failed" | "unsupported" };

type Props = Pick<ReplyBodyProps, "client" | "workspaceRoot"> & {
  source: string;
  label: string;
};

export function ReplyVideo({ source, label, client, workspaceRoot }: Props) {
  const { t } = useTranslation();
  const active = useRetainedPanelActive();
  const [attempt, setAttempt] = useState(0);
  const [confirmed, setConfirmed] = useState(false);
  const [state, setState] = useState<VideoState>({ kind: "pending" });

  useEffect(() => {
    if (!active) {
      setState({ kind: "pending" });
      setConfirmed(false);
      return;
    }
    let cancelled = false;
    let file: File | undefined;
    function cleanup() {
      if (file?.exists) file.delete();
    }
    async function prepare() {
      setState({ kind: "pending" });
      if (/^https:\/\//i.test(source)) {
        setState({ kind: "ready", uri: source });
        return;
      }
      const path = resolveMarkdownPreviewImageSource({ source, workspaceRoot, markdownPath: "" });
      const target = path && resolveAssistantImageSource({ source: path, workspaceRoot });
      if (!client || !target || target.kind !== "file_rpc") {
        setState({ kind: "failed" });
        return;
      }
      const first = await client.readChatVideo(target.cwd, target.path);
      if (cancelled) return;
      const { totalSize, revision, mimeType } = first;
      if (totalSize > AUTO_PREVIEW_BYTES && !confirmed) {
        setState({ kind: "confirm", size: Math.ceil(totalSize / (1024 * 1024)) });
        return;
      }
      const ext = videoExtension(mimeType);
      file = new File(Paths.cache, `paseo-reply-${Date.now()}-${nextFile++}.${ext}`);
      file.create();
      const handle = file.open();
      try {
        handle.writeBytes(first.bytes);
        let offset = first.bytes.length;
        while (offset < totalSize) {
          setState({ kind: "pending", percent: (offset / totalSize) * 100 });
          const chunk = await client.readChatVideo(target.cwd, target.path, { offset, revision });
          if (cancelled) return;
          handle.writeBytes(chunk.bytes);
          offset += chunk.bytes.length;
        }
      } finally {
        handle.close();
      }
      setState({ kind: "ready", uri: file.uri });
    }
    void prepare().catch((error: unknown) => {
      if (cancelled) return;
      cleanup();
      const unsupported =
        error instanceof Error && "code" in error && error.code === "unsupported_capability";
      setState({ kind: unsupported ? "unsupported" : "failed" });
    });
    return () => {
      cancelled = true;
      cleanup();
    };
  }, [active, source, client, workspaceRoot, confirmed, attempt]);

  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const confirm = useCallback(() => setConfirmed(true), []);
  if (!active) return <View style={styles.frame} />;
  if (state.kind === "ready") {
    return <InlinePlayer uri={state.uri} label={label} start={confirmed} retry={retry} />;
  }
  if (state.kind === "pending") {
    return (
      <View style={styles.frame}>
        {state.percent === undefined ? (
          <ActivityIndicator />
        ) : (
          <ProgressBar percent={state.percent} style={styles.progress} />
        )}
      </View>
    );
  }
  let action = t("message.attachments.videoRetry");
  if (state.kind === "confirm") action = t("message.attachments.loadVideo", { size: state.size });
  if (state.kind === "unsupported") action = t("message.attachments.videoUpdate");
  return (
    <PressHighlight
      highlightStyle={styles.pressed}
      accessibilityRole="button"
      disabled={state.kind === "unsupported"}
      style={styles.frame}
      onPress={state.kind === "confirm" ? confirm : retry}
    >
      <PlayIcon size={24} />
      <Text numberOfLines={1} style={styles.title}>
        {label}
      </Text>
      <Text style={styles.action}>{action}</Text>
    </PressHighlight>
  );
}

function InlinePlayer({
  uri,
  label,
  start,
  retry,
}: {
  uri: string;
  label: string;
  start: boolean;
  retry: () => void;
}) {
  const { t } = useTranslation();
  const player = useVideoPlayer(uri, (instance) => {
    if (start) instance.play();
  });
  const [started, setStarted] = useState(start);
  const play = useCallback(() => {
    setStarted(true);
    player.play();
  }, [player]);
  const { status } = useEvent(player, "statusChange", { status: player.status });
  const track = useEvent(player, "videoTrackChange")?.videoTrack ?? player.videoTrack;
  const size = track?.size;
  const aspectRatio = size?.width && size.height ? size.width / size.height : 16 / 9;
  return status === "error" ? (
    <PressHighlight
      highlightStyle={styles.pressed}
      accessibilityRole="button"
      onPress={retry}
      style={styles.frame}
    >
      <Text style={styles.title} numberOfLines={1}>
        {label}
      </Text>
      <Text style={styles.action}>{t("message.attachments.videoRetry")}</Text>
    </PressHighlight>
  ) : (
    <View testID="reply-video" style={[styles.frame, styles.player, { aspectRatio }]}>
      <VideoView
        style={styles.content}
        accessibilityLabel={label}
        player={player}
        nativeControls={started}
        contentFit="contain"
        fullscreenOptions={fullscreen}
      />
      {!started ? (
        <PressHighlight
          accessibilityLabel={label}
          accessibilityRole="button"
          testID="reply-video-play"
          style={styles.overlay}
          highlightStyle={styles.pressed}
          onPress={play}
        >
          <View style={styles.playButton}>
            <Play size={23} color="#fff" fill="#fff" />
          </View>
        </PressHighlight>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  overlay: { position: "absolute", inset: 0, justifyContent: "center", alignItems: "center" },
  playButton: {
    width: 58,
    height: 58,
    borderRadius: theme.borderRadius.full,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "rgba(255,255,255,0.5)",
    alignItems: "center",
    justifyContent: "center",
    paddingLeft: 3,
    backgroundColor: "rgba(20,20,20,0.62)",
  },
  pressed: { opacity: 0.72 },
  frame: {
    width: "100%",
    aspectRatio: 16 / 9,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius["2xl"],
    borderCurve: "continuous",
    overflow: "hidden",
    gap: theme.spacing[2],
    backgroundColor: theme.colors.surface2,
  },
  player: { backgroundColor: "#000000", maxHeight: 448 },
  content: { width: "100%", height: "100%" },
  progress: { width: "55%" },
  title: { color: theme.colors.foreground, fontSize: theme.fontSize.base, maxWidth: "90%" },
  action: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm, textAlign: "center" },
}));
