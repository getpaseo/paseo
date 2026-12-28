import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { useFileUrl, type PluginFile } from "@getpaseo/plugin/client";
import Download from "lucide-react-native/icons/download";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { resolveFilePreviewReadTarget } from "@/file-explorer/preview-target";
import { useFileDownload } from "@/hooks/use-file-download";
import { FilePanelLoading } from "../loading";
import type { BuiltinFilePanelProps } from "../panels";
import { FileVideoPlayer } from "./player";

// file.url() buffers the whole file before creating a local URL, including over the relay.
// Bound that allocation on phones until the file API supports streaming media.
export const MAX_VIDEO_PREVIEW_BYTES = 64 * 1024 * 1024;

interface VideoActions {
  onDownload: () => void;
  onRetry: () => void;
}

export function VideoFilePanel({ file, host, workspaceId }: BuiltinFilePanelProps) {
  const { t } = useTranslation();
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((current) => current + 1), []);
  const target = resolveFilePreviewReadTarget({ path: file.path });
  const downloadFile = useFileDownload({
    serverId: host.id,
    workspaceId,
    workspaceRoot: target?.cwd ?? "",
  });
  const download = useCallback(() => {
    downloadFile({ fileName: file.name, path: file.path });
  }, [downloadFile, file]);

  if (file.size > MAX_VIDEO_PREVIEW_BYTES) {
    return <VideoPreviewError message={t("panels.file.tooLargeToDisplay")} onDownload={download} />;
  }
  return <VideoPreview key={attempt} file={file} onDownload={download} onRetry={retry} />;
}

function VideoPreview({ file, ...actions }: VideoActions & { file: PluginFile }) {
  const url = useFileUrl(file);
  if (url.status === "loading") return <FilePanelLoading />;
  if (url.status === "error") {
    return <VideoPreviewError message={url.error.message} {...actions} />;
  }
  return <LoadedVideo key={url.url} uri={url.url} {...actions} />;
}

function LoadedVideo({ uri, ...actions }: VideoActions & { uri: string }) {
  const { t } = useTranslation();
  const [failed, setFailed] = useState(false);
  const fail = useCallback(() => setFailed(true), []);
  if (failed) {
    return <VideoPreviewError message={t("panels.file.failedToLoadPreview")} {...actions} />;
  }
  return <FileVideoPlayer uri={uri} onError={fail} />;
}

function VideoPreviewError({
  message,
  onDownload,
  onRetry,
}: Pick<VideoActions, "onDownload"> &
  Partial<Pick<VideoActions, "onRetry">> & { message: string }) {
  const { t } = useTranslation();
  return (
    <View style={styles.centerState} role="alert">
      <Text style={styles.errorText}>{message}</Text>
      {onRetry ? (
        <Button variant="outline" onPress={onRetry}>
          {t("common.actions.retry")}
        </Button>
      ) : null}
      <Button variant="outline" leftIcon={Download} onPress={onDownload}>
        {t("workspace.fileActions.download")}
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  centerState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[3],
    padding: theme.spacing[4],
  },
  errorText: {
    color: theme.colors.destructive,
    fontSize: theme.fontSize.base,
    textAlign: "center",
  },
}));
