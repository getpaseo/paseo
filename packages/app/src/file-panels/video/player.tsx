import { useEffect, useLayoutEffect } from "react";
import { StyleSheet, View } from "react-native";
import { useEvent } from "expo";
import { useVideoPlayer, VideoView } from "expo-video";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useAppVisible } from "@/hooks/use-app-visible";
import { FilePanelLoading } from "../loading";

const FULLSCREEN_OPTIONS = { enable: true };

export interface FileVideoPlayerProps {
  uri: string;
  onError: () => void;
}

export function FileVideoPlayer({ uri, onError }: FileVideoPlayerProps) {
  // The hook releases the native player on unmount. Never autoplay a workspace file.
  // https://docs.expo.dev/versions/v57.0.0/sdk/video/#usevideoplayersource-setup
  const player = useVideoPlayer(uri);
  const { status } = useEvent(player, "statusChange", { status: player.status });
  const panelActive = useRetainedPanelActive();
  const appVisible = useAppVisible();
  const active = panelActive && appVisible;

  // Pause before VideoView detaches on web and before the native hook releases the player.
  // https://react.dev/reference/react/useLayoutEffect#parameters
  useLayoutEffect(() => () => player.pause(), [player]);

  useEffect(() => {
    if (!active) player.pause();
  }, [active, player]);

  useEffect(() => {
    if (status === "error") onError();
  }, [onError, status]);

  return (
    <View style={styles.container} testID="video-file-preview">
      <VideoView
        style={styles.video}
        player={player}
        nativeControls
        contentFit="contain"
        fullscreenOptions={FULLSCREEN_OPTIONS}
        playsInline
      />
      {status === "loading" ? <FilePanelLoading /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, minHeight: 0 },
  video: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    width: "100%",
    height: "100%",
  },
});
