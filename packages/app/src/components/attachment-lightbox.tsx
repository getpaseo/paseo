import { useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { Modal } from "@/components/ui/modal";
import {
  systemBackPress,
  type BackPressSource,
} from "@/components/ui/isolated-bottom-sheet-modal";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTranslation } from "react-i18next";
import type { AttachmentMetadata } from "@/attachments/types";
import {
  type AttachmentPreviewUrl,
  useAttachmentPreviewUrl,
} from "@/attachments/use-attachment-preview-url";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { FLOATING_RAIL } from "@/components/ui/floating-control";
import { Icon } from "@/components/ui/icon";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { ToolbarChrome, ToolbarPill } from "@/components/ui/toolbar-chrome";
import { isWeb } from "@/constants/platform";
import { SPACING } from "@/styles/theme";
import { WindowChromeRootRegion } from "@/utils/desktop-window";
import { ZoomableImage } from "@/components/zoomable-viewport/image";
import type { ViewportSize } from "@/components/zoomable-viewport/geometry";
import { OverlayLayerProvider, useGlobalOverlayLayer } from "@/lib/overlay-root";
import { WindowSafeArea } from "@/window-layout";

export type ImageLightboxSource =
  | { type: "attachment"; metadata: AttachmentMetadata }
  | { type: "uri"; uri: string; contentSize?: ViewportSize; suggestedFileName?: string | null };

interface AttachmentLightboxProps {
  source: ImageLightboxSource | null;
  onClose: () => void;
}

function LightboxTopRow({ label, onClose }: { label: string; onClose: () => void }) {
  return (
    <View pointerEvents="box-none" style={styles.topRow} testID="attachment-lightbox-top-row">
      <ToolbarChrome bareChromeScope="header-island">
        <ToolbarPill testID="attachment-lightbox-close-pill">
          <LightboxCloseButton label={label} onClose={onClose} />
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

/**
 * While the lightbox is open, Android Back closes it instead of leaving the app. The native
 * Modal usually routes Back to `onRequestClose` below; when the press falls through to the
 * activity instead, this claims it for the same close.
 */
export function useLightboxHardwareBackClose(input: {
  enabled: boolean;
  onClose: () => void;
  backPressSource?: BackPressSource;
}): void {
  const { enabled, onClose, backPressSource = systemBackPress } = input;
  useEffect(() => {
    if (!enabled) return;
    return backPressSource.subscribe(() => {
      onClose();
      return true;
    });
  }, [backPressSource, enabled, onClose]);
}

export function AttachmentLightbox({ source, onClose }: AttachmentLightboxProps) {
  const metadata = source?.type === "attachment" ? source.metadata : null;
  const attachmentPreview = useAttachmentPreviewUrl(metadata);
  const image: AttachmentPreviewUrl =
    source?.type === "uri" ? { status: "ready", url: source.uri } : attachmentPreview;
  const url = image.status === "ready" ? image.url : null;
  const contentSize = source?.type === "uri" ? source.contentSize : undefined;
  const suggestedFileName =
    source?.type === "attachment" ? source.metadata.fileName : source?.suggestedFileName;
  const [errored, setErrored] = useState(false);
  const failed = errored || image.status === "failed";
  const panelActive = useRetainedPanelActive();
  const open = source !== null && panelActive;
  const modalLayer = useGlobalOverlayLayer("modal", open);
  useLightboxHardwareBackClose({ enabled: open, onClose });

  useEffect(() => {
    setErrored(false);
  }, [metadata?.id, url]);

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

  const handleImageError = useCallback(() => setErrored(true), []);

  if (!open) {
    return null;
  }

  return (
    <OverlayLayerProvider layer={modalLayer}>
      <Modal transparent animationType="fade" statusBarTranslucent visible onRequestClose={onClose}>
        <View style={styles.root}>
          {/* The modal draws over the whole window: its insets are the window's, not the ones left
              where the image was opened (inside a sheet tab, the bottom one is already spent). */}
          <WindowSafeArea>
            <WindowChromeRootRegion corners="both">
              <View ref={overlayHandle.ref} tabIndex={isWeb ? -1 : undefined} style={styles.root}>
                <LightboxModalBody
                  contentSize={contentSize}
                  failed={failed}
                  onClose={onClose}
                  onImageError={handleImageError}
                  suggestedFileName={suggestedFileName}
                  url={url}
                />
              </View>
            </WindowChromeRootRegion>
          </WindowSafeArea>
        </View>
      </Modal>
    </OverlayLayerProvider>
  );
}

function LightboxModalBody({
  contentSize,
  failed,
  onClose,
  onImageError,
  suggestedFileName,
  url,
}: {
  contentSize: ViewportSize | undefined;
  failed: boolean;
  onClose: () => void;
  onImageError: () => void;
  suggestedFileName: string | null | undefined;
  url: string | null;
}) {
  const { t } = useTranslation();
  return (
    <>
      <Pressable
        testID="attachment-lightbox-backdrop"
        tabIndex={isWeb ? -1 : undefined}
        accessibilityRole="button"
        accessibilityLabel={t("message.attachments.dismissImage")}
        onPress={onClose}
        style={styles.backdrop}
      />
      <LightboxImageArea closeLabel={t("message.attachments.closeImage")} onClose={onClose}>
        {failed ? (
          <Text style={styles.errorText}>{t("message.attachments.imageLoadFailed")}</Text>
        ) : null}
        {!failed && url ? (
          <ZoomableImage
            accessibilityLabel={t("composer.attachments.openImage")}
            contentSize={contentSize}
            fit={LIGHTBOX_FIT}
            onError={onImageError}
            onPressOutsideContent={onClose}
            style={styles.imageViewport}
            suggestedFileName={suggestedFileName}
            testID="attachment-lightbox"
            uri={url}
          />
        ) : null}
      </LightboxImageArea>
    </>
  );
}

function LightboxImageArea({
  closeLabel,
  onClose,
  children,
}: {
  closeLabel: string;
  onClose: () => void;
  children: ReactNode;
}) {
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
      <LightboxTopRow label={closeLabel} onClose={onClose} />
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
