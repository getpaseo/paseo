import { memo, useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { Image as ExpoImage } from "expo-image";
import ImageOff from "lucide-react-native/icons/image-off";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ToolCallImage } from "@getpaseo/protocol/agent-types";
import {
  useAcquiredImages,
  type AcquiredImageEntry,
  type AcquiredImageRequest,
} from "@/assistant-image/use-acquired-images";
import type { RasterImageDimensions } from "@/assistant-image/raster-dimensions";
import { getFileNameFromPath } from "@/attachments/utils";
import { AttachmentLightbox, type ImageLightboxSource } from "@/components/attachment-lightbox";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import type { Theme } from "@/styles/theme";
import { computeToolCallImageFrameSize } from "@/tool-calls/images";
import { getCodeInsets } from "./code-insets";
import { useToolCallSheetNestedOverlay } from "./tool-call-sheet-overlay";

const HTTPS_URL_SCHEME = /^https:\/\//i;
const PreviewImage = withUnistyles(ExpoImage);
const ThemedImageOff = withUnistyles(ImageOff);
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function resolveDisplayFileName(source: string): string | null {
  const trimmed = source.trim();
  if (!trimmed) return null;
  if (HTTPS_URL_SCHEME.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return getFileNameFromPath(decodeURIComponent(parsed.pathname));
    } catch {
      return getFileNameFromPath(trimmed);
    }
  }
  return getFileNameFromPath(trimmed);
}

function buildToolCallImageRequest(image: ToolCallImage): AcquiredImageRequest {
  const trimmed = image.source.trim();
  if (HTTPS_URL_SCHEME.test(trimmed)) {
    return { kind: "direct", source: image.source, url: trimmed };
  }
  return { kind: "file", source: image.source, resolvedSource: image.source };
}

export interface ToolCallImagePreviewsProps {
  images: readonly ToolCallImage[];
  serverId?: string;
  cwd?: string;
  occurrenceKey?: string;
  itemTimestampMs?: number;
  /** Draws a subtle bottom seam when text or error sections render below the previews. */
  hasFollowingSections?: boolean;
  /** Optional client override (defaults to `useHostRuntimeClient(serverId)`). */
  client?: Pick<DaemonClient, "readFileConditional"> | null;
  /** Optional dimension measurer override (defaults to `measureImage`). */
  measureImage?: (uri: string) => Promise<RasterImageDimensions>;
  /** Optional fetch implementation override for remote raster Content-Type verification. */
  fetchRemoteImage?: typeof fetch;
}

export const ToolCallImagePreviews = memo(function ToolCallImagePreviews({
  images,
  serverId,
  cwd,
  occurrenceKey,
  itemTimestampMs,
  hasFollowingSections = false,
  client,
  measureImage,
  fetchRemoteImage,
}: ToolCallImagePreviewsProps) {
  const { t } = useTranslation();
  // External store lookup works across portals such as ToolCallSheetModal.
  const hostClient = useHostRuntimeClient(serverId ?? "");
  let resolvedClient: Pick<DaemonClient, "readFileConditional"> | null = null;
  if (client !== undefined) {
    resolvedClient = client;
  } else if (serverId) {
    resolvedClient = hostClient;
  }

  const keyedImages = useMemo(() => {
    const seen = new Map<string, number>();
    return images.map((image) => {
      const count = seen.get(image.source) ?? 0;
      seen.set(image.source, count + 1);
      return {
        image,
        key: count === 0 ? image.source : `${image.source}#${count}`,
      };
    });
  }, [images]);

  const requests = useMemo<AcquiredImageRequest[]>(
    () => images.map(buildToolCallImageRequest),
    [images],
  );

  const entries = useAcquiredImages({
    requests,
    client: resolvedClient,
    workspaceRoot: cwd,
    serverId,
    occurrenceKey,
    itemTimestampMs,
    rasterOnly: true,
    queryKeyPrefix: "toolCallImage",
    unavailableMessage: t("message.attachments.imageUnavailable"),
    measureImage,
    fetchRemoteImage,
  });

  const [lightboxSource, setLightboxSource] = useState<ImageLightboxSource | null>(null);
  const closeLightbox = useCallback(() => setLightboxSource(null), []);
  useToolCallSheetNestedOverlay(lightboxSource !== null, closeLightbox);

  const multiple = images.length > 1;
  const containerStyle = useMemo(
    () => [
      multiple ? styles.gridContainer : styles.singleContainer,
      hasFollowingSections && styles.containerWithFollowingSections,
    ],
    [hasFollowingSections, multiple],
  );

  return (
    <>
      <View testID="tool-call-image-previews" style={containerStyle}>
        {keyedImages.map(({ image, key }, index) => {
          const entry = entries[index];
          if (!entry) return null;
          return (
            <ToolCallImageTile
              key={key}
              image={image}
              entry={entry}
              multiple={multiple}
              index={index}
              onOpenLightbox={setLightboxSource}
            />
          );
        })}
      </View>
      {lightboxSource ? (
        <AttachmentLightbox source={lightboxSource} onClose={closeLightbox} />
      ) : null}
    </>
  );
});

interface ToolCallImageTileProps {
  image: ToolCallImage;
  entry: AcquiredImageEntry;
  multiple: boolean;
  index: number;
  onOpenLightbox: (source: ImageLightboxSource) => void;
}

const ToolCallImageTile = memo(function ToolCallImageTile({
  image,
  entry,
  multiple,
  index,
  onOpenLightbox,
}: ToolCallImageTileProps) {
  const { t } = useTranslation();
  const [failedUri, setFailedUri] = useState<string | null>(null);
  const fileName = useMemo(() => resolveDisplayFileName(image.source), [image.source]);
  const imageSource = useMemo(() => (entry.uri ? { uri: entry.uri } : undefined), [entry.uri]);

  const handleImageError = useCallback(() => {
    if (entry.uri) {
      setFailedUri(entry.uri);
    }
  }, [entry.uri]);

  const handlePress = useCallback(() => {
    if (!entry.uri) return;
    if (entry.attachment) {
      onOpenLightbox({ type: "attachment", metadata: entry.attachment });
      return;
    }
    onOpenLightbox({
      type: "uri",
      uri: entry.uri,
      ...(entry.dimensions ? { contentSize: entry.dimensions } : {}),
      suggestedFileName: fileName,
    });
  }, [entry.attachment, entry.dimensions, entry.uri, fileName, onOpenLightbox]);

  const isUnavailable =
    entry.status === "unavailable" || (entry.uri !== undefined && failedUri === entry.uri);

  if (isUnavailable) {
    return (
      <View testID={`tool-call-image-unavailable-${index}`} style={styles.unavailableCard}>
        <ThemedImageOff size={16} uniProps={mutedIconMapping} />
        <View style={styles.unavailableTextGroup}>
          <Text style={styles.unavailableLabel}>{t("message.attachments.imageUnavailable")}</Text>
          {fileName ? (
            <Text style={styles.unavailableFileName} numberOfLines={1} ellipsizeMode="middle">
              {fileName}
            </Text>
          ) : null}
        </View>
      </View>
    );
  }

  const frame = computeToolCallImageFrameSize(entry.dimensions, multiple);
  const frameStyle = inlineUnistylesStyle({
    width: frame.width,
    aspectRatio: frame.aspectRatio,
  });

  if (entry.status !== "ready" || !entry.uri) {
    return (
      <View
        testID={`tool-call-image-loading-${index}`}
        accessibilityRole="image"
        accessibilityLabel={image.alt ?? fileName ?? t("composer.attachments.openImage")}
        style={[styles.loadingFrame, frameStyle]}
      />
    );
  }

  const openLabel = image.alt?.trim() || fileName || t("composer.attachments.openImage");

  return (
    <PressHighlight
      testID={`tool-call-image-trigger-${index}`}
      onPress={handlePress}
      accessibilityRole="button"
      accessibilityLabel={openLabel}
      style={[styles.imageFrame, frameStyle]}
      highlightStyle={styles.imageFramePressed}
    >
      <PreviewImage
        testID={`tool-call-image-${index}`}
        source={imageSource}
        contentFit="contain"
        transition={null}
        draggable={false}
        onError={handleImageError}
        style={styles.previewImage}
      />
    </PressHighlight>
  );
});

const styles = StyleSheet.create((theme) => {
  const insets = getCodeInsets(theme);
  return {
    singleContainer: {
      padding: insets.padding,
      alignItems: "flex-start",
    },
    gridContainer: {
      padding: insets.padding,
      flexDirection: "row",
      flexWrap: "wrap",
      alignItems: "flex-start",
      gap: theme.spacing[2],
    },
    containerWithFollowingSections: {
      borderBottomWidth: theme.borderWidth[1],
      borderBottomColor: theme.colors.border,
    },
    imageFrame: {
      maxWidth: "100%",
      borderRadius: theme.borderRadius.md,
      borderWidth: theme.borderWidth[1],
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
      overflow: "hidden",
    },
    imageFramePressed: {
      opacity: 0.85,
    },
    previewImage: {
      width: "100%",
      height: "100%",
    },
    loadingFrame: {
      maxWidth: "100%",
      borderRadius: theme.borderRadius.md,
      borderWidth: theme.borderWidth[1],
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface3,
    },
    unavailableCard: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[2],
      paddingHorizontal: theme.spacing[3],
      paddingVertical: theme.spacing[2],
      borderRadius: theme.borderRadius.md,
      borderWidth: theme.borderWidth[1],
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
      maxWidth: "100%",
    },
    unavailableTextGroup: {
      flexShrink: 1,
      minWidth: 0,
      gap: 2,
    },
    unavailableLabel: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
      fontWeight: theme.fontWeight.normal,
    },
    unavailableFileName: {
      color: theme.colors.foregroundExtraMuted,
      fontSize: theme.fontSize.sm,
      fontWeight: theme.fontWeight.normal,
    },
  };
});
