import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";

export function FileVideoPreview({
  uri,
  testID,
}: {
  uri: string;
  extension?: string;
  testID?: string;
}) {
  const { t } = useTranslation();
  // Chromium has no HEVC or Matroska decoder, so most `.mov` and every `.mkv` file lands here.
  // The error belongs to the URI that failed; the next one starts clean.
  const [failedUri, setFailedUri] = useState<string | null>(null);
  const handleError = useCallback(() => setFailedUri(uri), [uri]);
  if (failedUri === uri) {
    return (
      <View role="status" style={styles.status}>
        <Text style={styles.statusText}>{t("panels.file.videoPlaybackUnsupported")}</Text>
      </View>
    );
  }
  return (
    <View style={styles.container}>
      <video
        key={uri}
        data-testid={testID}
        src={uri}
        controls
        playsInline
        preload="metadata"
        onError={handleError}
        style={videoStyle}
      />
    </View>
  );
}

// React Native's web styles cannot reach the intrinsic size of a media element, so the tag gets
// plain CSS. `contain` keeps the frame in the panel whatever the video's aspect ratio.
const videoStyle = {
  display: "block",
  width: "100%",
  height: "100%",
  maxWidth: "100%",
  maxHeight: "100%",
  objectFit: "contain",
  backgroundColor: "black",
} as const;

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    minHeight: 0,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "black",
  },
  status: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: theme.spacing[4],
    backgroundColor: theme.colors.surface0,
  },
  statusText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    textAlign: "center",
  },
}));
