import { useCallback, useMemo, useState, type ReactNode } from "react";
import { ActivityIndicator, Image, type ImageProps, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { sharePhoto } from "@/attachments/share-photo";
import { PressHighlight } from "@/components/ui/press-highlight";
import { AttachmentLightbox } from "@/components/attachment-lightbox";
import { getFileNameFromPath } from "@/attachments/utils";
import { MarkdownRenderer } from "./renderer";
import { MarkdownBlockStack } from "./block-stack";
import { useMarkdownSource } from "./images";
import { replyMedia, type ReplyMedia } from "./reply-media";
import type { ReplyBodyProps } from "./reply-body";
import { ReplyVideo } from "./reply-video.ios";

export function ReplyBody(props: ReplyBodyProps) {
  const { text, streaming, destinations } = props;
  const blocks = useMemo(
    () => (streaming || destinations === "https" ? [] : replyMedia(text)),
    [text, streaming, destinations],
  );
  if (!blocks.length) return <MarkdownRenderer {...props} />;

  const parts: ReactNode[] = [];
  let offset = 0;
  function prose(end: number) {
    const body = text.slice(offset, end).replace(/^\s*\n|\n\s*$/g, "");
    if (body.trim()) parts.push(<MarkdownRenderer {...props} text={body} key={offset} />);
  }
  for (const media of blocks) {
    prose(media.start);
    const key = JSON.stringify([props.serverId, props.occurrenceKey, media.start, media.source]);
    const label = media.label || getFileNameFromPath(media.source.split(/[?#]/)[0]) || media.source;
    parts.push(
      media.kind === "video" ? (
        <ReplyVideo
          key={key}
          label={label}
          source={media.source}
          client={props.client}
          workspaceRoot={props.workspaceRoot}
        />
      ) : (
        <ReplyImage key={key} label={label} media={media} context={props} />
      ),
    );
    offset = media.end;
  }
  prose(text.length);
  return <MarkdownBlockStack>{parts}</MarkdownBlockStack>;
}

function ReplyImage({
  media,
  label,
  context,
}: {
  media: ReplyMedia;
  label: string;
  context: ReplyBodyProps;
}) {
  const { t } = useTranslation();
  const [aspectRatio, setAspectRatio] = useState(1.6);
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  // Reuse the host-aware, occurrence-scoped image cache. Never pass a host path
  // to UIKit as a local device URL.
  const source = media.source.replaceAll(" ", "%20");
  const { firstImage } = useMarkdownSource(`![](<${source}>)`, context, {}, context.occurrenceKey);
  const uri = firstImage?.uri;
  const image = useMemo(() => (uri ? { uri } : undefined), [uri]);
  const fullscreen = useMemo(
    () => (uri ? { type: "uri" as const, uri, fileName: label } : null),
    [uri, label],
  );
  const show = useCallback(() => setOpen(true), []);
  const hide = useCallback(() => setOpen(false), []);
  const share = useCallback(() => {
    if (uri) void sharePhoto(uri, label);
  }, [uri, label]);
  const handleError = useCallback(() => setFailed(true), []);
  const handleLoad = useCallback<NonNullable<ImageProps["onLoad"]>>(
    ({ nativeEvent: { source: size } }) => {
      if (size.width && size.height) setAspectRatio(size.width / size.height);
    },
    [],
  );
  if (!firstImage || firstImage.status === "unavailable" || failed) {
    return (
      <Text style={styles.failure}>
        {t("message.attachments.imageUnavailable")} · {label}
      </Text>
    );
  }
  if (!uri || firstImage.status === "pending") {
    return (
      <View style={[styles.preview, { aspectRatio }]}>
        <ActivityIndicator />
      </View>
    );
  }
  return (
    <>
      <PressHighlight
        highlightStyle={styles.pressed}
        testID="reply-image"
        accessibilityRole="imagebutton"
        accessibilityLabel={label}
        onPress={show}
        onLongPress={share}
        style={[styles.preview, { aspectRatio }]}
      >
        <Image
          source={image}
          resizeMode="contain"
          style={styles.content}
          onLoad={handleLoad}
          onError={handleError}
        />
      </PressHighlight>
      {open ? <AttachmentLightbox source={fullscreen} onClose={hide} /> : null}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  pressed: { opacity: 0.72 },
  preview: {
    width: "100%",
    maxHeight: 448,
    justifyContent: "center",
    alignItems: "center",
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius["2xl"],
    borderCurve: "continuous",
    overflow: "hidden",
  },
  content: { width: "100%", height: "100%" },
  failure: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },
}));
