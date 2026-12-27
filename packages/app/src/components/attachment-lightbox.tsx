import { useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { Modal } from "@/components/ui/modal";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTranslation } from "react-i18next";
import type { AttachmentMetadata } from "@/attachments/types";
import { sharePhoto } from "@/attachments/share-photo";
import {
  type AttachmentPreviewUrl,
  useAttachmentPreviewUrl,
} from "@/attachments/use-attachment-preview-url";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { FLOATING_RAIL } from "@/components/ui/floating-control";
import Share from "lucide-react-native/icons/share";
import { Icon } from "@/components/ui/icon";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { ToolbarChrome, ToolbarPill } from "@/components/ui/toolbar-chrome";
import { isIOS, isWeb } from "@/constants/platform";
import { SPACING } from "@/styles/theme";
import { WindowChromeRootRegion } from "@/utils/desktop-window";
import { ZoomableImage } from "@/components/zoomable-viewport/image";
import type { ViewportSize } from "@/components/zoomable-viewport/geometry";
import { useGlobalOverlayLayer } from "@/lib/overlay-root";
import { WindowSafeArea } from "@/window-layout";

export type ImageLightboxSource =
  | { type: "attachment"; metadata: AttachmentMetadata }
  | { type: "uri"; uri: string; fileName?: string; contentSize?: ViewportSize };

interface AttachmentLightboxProps {
  source: ImageLightboxSource | null;
  onClose: () => void;
}

interface LightboxControls {
  closeLabel: string;
  onClose: () => void;
  onShare?: () => void;
  sharing: boolean;
}

function LightboxTopRow({ closeLabel, onClose, onShare, sharing }: LightboxControls) {
  const { t } = useTranslation();
  return (
    <View pointerEvents="box-none" style={styles.topRow} testID="attachment-lightbox-top-row">
      <ToolbarChrome bareChromeScope="header-island">
        <ToolbarPill testID="attachment-lightbox-close-pill">
          {onShare ? (
            <ToolbarButton
              size="large"
              testID="attachment-lightbox-share"
              label={t("message.attachments.sharePhoto")}
              onPress={onShare}
              disabled={sharing}
            >
              {sharing ? (
                <ActivityIndicator size="small" />
              ) : (
                <Icon source={Share} bareTone="onDarkBackdrop" />
              )}
            </ToolbarButton>
          ) : null}
          <LightboxCloseButton label={closeLabel} onClose={onClose} />
        </ToolbarPill>
      </ToolbarChrome>
    </View>
  );
}

const LIGHTBOX_FIT = { padding: SPACING[4], maxWidth: 960, maxHeight: 640 };

function LightboxCloseButton({ label, onClose }: { label: string; onClose: () => void }) {
  return (
    <ToolbarButton size="large" label={label} onPress={onClose} testID="attachment-lightbox-close">
      <Icon name="close" bareTone="onDarkBackdrop" />
    </ToolbarButton>
  );
}

function useLightboxImage(source: ImageLightboxSource | null) {
  const metadata = source?.type === "attachment" ? source.metadata : null;
  const attachmentPreview = useAttachmentPreviewUrl(metadata);
  const image: AttachmentPreviewUrl =
    source?.type === "uri" ? { status: "ready", url: source.uri } : attachmentPreview;
  const url = image.status === "ready" ? image.url : null;
  const fileName = source?.type === "uri" ? source.fileName : metadata?.fileName;
  const contentSize = source?.type === "uri" ? source.contentSize : undefined;
  const [errored, setErrored] = useState(false);
  const failed = errored || image.status === "failed";

  useEffect(() => {
    setErrored(false);
  }, [metadata?.id, url]);

  const handleImageError = useCallback(() => setErrored(true), []);

  return { url, fileName, contentSize, failed, handleImageError };
}

export function AttachmentLightbox({ source, onClose }: AttachmentLightboxProps) {
  const { t } = useTranslation();
  const { url, fileName, contentSize, failed, handleImageError } = useLightboxImage(source);
  const panelActive = useRetainedPanelActive();
  const open = source !== null && panelActive;
  const modalLayer = useGlobalOverlayLayer("modal", open);
  const shareRequest = useRef<AbortController | null>(null);
  const [sharing, setSharing] = useState(false);

  useEffect(() => {
    setSharing(false);
    return () => {
      shareRequest.current?.abort();
      shareRequest.current = null;
    };
  }, [open, url]);

  const handleShare = useCallback(async () => {
    if (!url || shareRequest.current) return;
    const request = new AbortController();
    shareRequest.current = request;
    setSharing(true);
    try {
      await sharePhoto(url, fileName, request.signal);
    } finally {
      if (shareRequest.current === request) {
        shareRequest.current = null;
        setSharing(false);
      }
    }
  }, [url, fileName]);

  // The image belongs to the panel that opened it and closes for good when that panel leaves the
  // screen. On web the Modal portals out of the hidden panel, and the hidden chat is frozen on the
  // next commit, so the lightbox must also unmount in this inactive commit (see MenuSurface).
  useEffect(() => {
    if (source !== null && !panelActive) onClose();
  }, [onClose, panelActive, source]);

  const handleOverlayKeyDown = useCallback(
    (event: KeyboardInputEvent) => {
      if (event.key !== "Escape") return false;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return true;
    },
    [onClose],
  );
  const overlayHandle = useOverlayRegistration({
    keys: ["Escape"],
    active: open,
    layer: modalLayer,
    onKeyDown: handleOverlayKeyDown,
  });

  if (!open) {
    return null;
  }

  return (
    <Modal transparent animationType="fade" statusBarTranslucent visible onRequestClose={onClose}>
      <View style={styles.root}>
        {/* The modal draws over the whole window: its insets are the window's, not the ones left
            where the image was opened (inside a sheet tab, the bottom one is already spent). */}
        <WindowSafeArea>
          <WindowChromeRootRegion corners="both">
            <View ref={overlayHandle.ref} tabIndex={isWeb ? -1 : undefined} style={styles.root}>
              <Pressable
                testID="attachment-lightbox-backdrop"
                tabIndex={isWeb ? -1 : undefined}
                accessibilityRole="button"
                accessibilityLabel={t("message.attachments.dismissImage")}
                onPress={onClose}
                style={styles.backdrop}
              />
              <LightboxImageArea
                closeLabel={t("message.attachments.closeImage")}
                onClose={onClose}
                onShare={isIOS && url && !failed ? handleShare : undefined}
                sharing={sharing}
              >
                {failed ? (
                  <Text style={styles.errorText}>{t("message.attachments.imageLoadFailed")}</Text>
                ) : null}
                {!failed && url ? (
                  <ZoomableImage
                    accessibilityLabel={t("composer.attachments.openImage")}
                    contentSize={contentSize}
                    fit={LIGHTBOX_FIT}
                    onError={handleImageError}
                    onPressOutsideContent={onClose}
                    style={styles.imageViewport}
                    testID="attachment-lightbox"
                    uri={url}
                  />
                ) : null}
              </LightboxImageArea>
            </View>
          </WindowChromeRootRegion>
        </WindowSafeArea>
      </View>
    </Modal>
  );
}

function LightboxImageArea({ children, ...controls }: LightboxControls & { children: ReactNode }) {
  const insets = useSafeAreaInsets();
  const style = useMemo(
    () => [
      styles.contentLayer,
      {
        paddingTop: insets.top,
        paddingRight: insets.right,
        paddingBottom: insets.bottom,
        paddingLeft: insets.left,
      },
    ],
    [insets.bottom, insets.left, insets.right, insets.top],
  );
  return (
    <View pointerEvents="box-none" style={style}>
      <LightboxTopRow {...controls} />
      <View pointerEvents="box-none" style={styles.imageArea}>
        {children}
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  backdrop: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: "rgba(0,0,0,0.9)",
  },
  contentLayer: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
  topRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    paddingHorizontal: FLOATING_RAIL,
    paddingTop: theme.spacing[2],
    flexShrink: 0,
  },
  imageArea: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  imageViewport: {
    flex: 1,
    width: "100%",
    alignSelf: "center",
  },
  errorText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
}));
