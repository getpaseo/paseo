import { useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { Modal } from "@/components/ui/modal";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import ChevronLeft from "lucide-react-native/icons/chevron-left";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import X from "lucide-react-native/icons/x";
import { useTranslation } from "react-i18next";
import type { AttachmentMetadata } from "@/attachments/types";
import {
  type AttachmentPreviewUrl,
  useAttachmentPreviewUrl,
} from "@/attachments/use-attachment-preview-url";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { isWeb } from "@/constants/platform";
import { SPACING } from "@/styles/theme";
import { WindowChromeRootRegion } from "@/utils/desktop-window";
import { ZoomableImage } from "@/components/zoomable-viewport/image";
import type { ViewportSize } from "@/components/zoomable-viewport/geometry";
import { useGlobalOverlayLayer } from "@/lib/overlay-root";
import { WindowSafeArea } from "@/window-layout";

export type ImageLightboxSource =
  | { type: "attachment"; metadata: AttachmentMetadata }
  | { type: "uri"; uri: string; contentSize?: ViewportSize };

export interface ImageLightboxPaging {
  index: number;
  count: number;
  onSelect: (index: number) => void;
}

interface AttachmentLightboxProps {
  source: ImageLightboxSource | null;
  onClose: () => void;
  /** Shown under the image. */
  title?: string;
  /** Previous and next controls, with the arrow keys on the web and a "2 / 3" position. */
  paging?: ImageLightboxPaging;
}

const LIGHTBOX_FIT = { padding: SPACING[4], maxWidth: 960, maxHeight: 640 };

export function AttachmentLightbox({ source, onClose, title, paging }: AttachmentLightboxProps) {
  const { t } = useTranslation();
  const metadata = source?.type === "attachment" ? source.metadata : null;
  const attachmentPreview = useAttachmentPreviewUrl(metadata);
  const image: AttachmentPreviewUrl =
    source?.type === "uri" ? { status: "ready", url: source.uri } : attachmentPreview;
  const url = image.status === "ready" ? image.url : null;
  const contentSize = source?.type === "uri" ? source.contentSize : undefined;
  const [errored, setErrored] = useState(false);
  const failed = errored || image.status === "failed";
  const panelActive = useRetainedPanelActive();
  const open = source !== null && panelActive;
  const modalLayer = useGlobalOverlayLayer("modal", open);

  useEffect(() => {
    setErrored(false);
  }, [metadata?.id, url]);

  // The image belongs to the panel that opened it and closes for good when that panel leaves the
  // screen. On web the Modal portals out of the hidden panel, and the hidden chat is frozen on the
  // next commit, so the lightbox must also unmount in this inactive commit (see MenuSurface).
  useEffect(() => {
    if (source !== null && !panelActive) onClose();
  }, [onClose, panelActive, source]);
  const pager = useLightboxPaging(paging);

  const handleOverlayKeyDown = useCallback(
    (event: KeyboardInputEvent) => {
      if (event.key !== "Escape") return pager.handleKeyDown(event);
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return true;
    },
    [onClose, pager],
  );
  const overlayHandle = useOverlayRegistration({
    keys: ["Escape"],
    active: open,
    layer: modalLayer,
    onKeyDown: handleOverlayKeyDown,
  });

  const actions = useMemo(
    () => [
      {
        icon: X,
        label: t("message.attachments.closeImage"),
        onPress: onClose,
        testID: "attachment-lightbox-close",
      },
    ],
    [onClose, t],
  );

  const handleImageError = useCallback(() => setErrored(true), []);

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
              <LightboxImageArea>
                {failed ? (
                  <Text style={styles.errorText}>{t("message.attachments.imageLoadFailed")}</Text>
                ) : null}
                {!failed && url ? (
                  <ZoomableImage
                    accessibilityLabel={t("composer.attachments.openImage")}
                    actions={actions}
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
              <LightboxPagingControls pager={pager} />
              <LightboxCaption title={title} paging={paging} />
            </View>
          </WindowChromeRootRegion>
        </WindowSafeArea>
      </View>
    </Modal>
  );
}

function LightboxImageArea({ children }: { children: ReactNode }) {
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
      <View pointerEvents="box-none" style={styles.imageArea}>
        {children}
      </View>
    </View>
  );
}

interface LightboxPager {
  active: boolean;
  hasPrevious: boolean;
  hasNext: boolean;
  goPrevious: () => void;
  goNext: () => void;
  /** `←` and `→` on the web; true when the key was consumed. */
  handleKeyDown: (event: KeyboardInputEvent) => boolean;
}

/** Inactive without paging or with one image, so the single-image viewer stays as it was. */
function useLightboxPaging(paging: ImageLightboxPaging | undefined): LightboxPager {
  const active = paging !== undefined && paging.count > 1;
  const hasPrevious = active && paging.index > 0;
  const hasNext = active && paging.index < paging.count - 1;
  const goPrevious = useCallback(() => {
    if (paging && hasPrevious) paging.onSelect(paging.index - 1);
  }, [hasPrevious, paging]);
  const goNext = useCallback(() => {
    if (paging && hasNext) paging.onSelect(paging.index + 1);
  }, [hasNext, paging]);
  const handleKeyDown = useCallback(
    (event: KeyboardInputEvent) => {
      if (!active || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return false;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "ArrowLeft") goPrevious();
      else goNext();
      return true;
    },
    [active, goNext, goPrevious],
  );
  return useMemo(
    () => ({ active, hasPrevious, hasNext, goPrevious, goNext, handleKeyDown }),
    [active, goNext, goPrevious, handleKeyDown, hasNext, hasPrevious],
  );
}

function LightboxPagingControls({ pager }: { pager: LightboxPager }) {
  const { t } = useTranslation();
  if (!pager.active) return null;
  return (
    <>
      <PagingButton
        disabled={!pager.hasPrevious}
        icon={ChevronLeft}
        label={t("message.attachments.previousImage")}
        onPress={pager.goPrevious}
        side="left"
        testID="attachment-lightbox-previous"
      />
      <PagingButton
        disabled={!pager.hasNext}
        icon={ChevronRight}
        label={t("message.attachments.nextImage")}
        onPress={pager.goNext}
        side="right"
        testID="attachment-lightbox-next"
      />
    </>
  );
}

function LightboxCaption({ title, paging }: { title?: string; paging?: ImageLightboxPaging }) {
  const { t } = useTranslation();
  const position =
    paging && paging.count > 1
      ? t("message.attachments.imagePosition", { current: paging.index + 1, total: paging.count })
      : null;
  if (!title && !position) return null;
  return (
    <View pointerEvents="none" style={styles.caption} testID="attachment-lightbox-caption">
      {title ? (
        <Text numberOfLines={1} style={styles.captionTitle}>
          {title}
        </Text>
      ) : null}
      {position ? <Text style={styles.captionPosition}>{position}</Text> : null}
    </View>
  );
}

function PagingButton({
  disabled,
  icon: Icon,
  label,
  onPress,
  side,
  testID,
}: {
  disabled: boolean;
  icon: typeof ChevronLeft;
  label: string;
  onPress: () => void;
  side: "left" | "right";
  testID: string;
}) {
  const buttonStyle = useCallback(
    ({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => [
      styles.pagingButton,
      side === "left" ? styles.pagingButtonLeft : styles.pagingButtonRight,
      hovered || pressed ? styles.pagingButtonHighlighted : null,
      disabled ? styles.pagingButtonDisabled : null,
    ],
    [disabled, side],
  );
  const accessibilityState = useMemo(() => ({ disabled }), [disabled]);
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={accessibilityState}
      disabled={disabled}
      hitSlop={8}
      onPress={onPress}
      style={buttonStyle}
      testID={testID}
    >
      <Icon size={styles.pagingIcon.width} color={styles.pagingIcon.color} />
    </Pressable>
  );
}

const PAGING_BUTTON_SIZE = 40;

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
  pagingButton: {
    position: "absolute",
    top: "50%",
    marginTop: -PAGING_BUTTON_SIZE / 2,
    width: PAGING_BUTTON_SIZE,
    height: PAGING_BUTTON_SIZE,
    borderRadius: PAGING_BUTTON_SIZE / 2,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.colors.surface2,
    zIndex: 1,
  },
  pagingButtonLeft: { left: theme.spacing[2] },
  pagingButtonRight: { right: theme.spacing[2] },
  pagingButtonHighlighted: { backgroundColor: theme.colors.surface3 },
  pagingButtonDisabled: { opacity: 0.35 },
  pagingIcon: { width: theme.iconSize.md, color: theme.colors.foreground },
  caption: {
    position: "absolute",
    left: theme.spacing[4],
    right: theme.spacing[4],
    bottom: theme.spacing[4],
    alignItems: "center",
    gap: theme.spacing[1],
  },
  captionTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    textAlign: "center",
  },
  captionPosition: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
