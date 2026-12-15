import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { View, type LayoutChangeEvent } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { AttachmentLightbox, type ImageLightboxSource } from "@/components/attachment-lightbox";
import type { ComboboxDesktopPlacement } from "@/components/ui/combobox";
import type { AttachmentMetadata } from "@/attachments/types";
import { CHIP_HEIGHT } from "./chip";
import { AttachmentChips } from "./chips";
import { describeKinds } from "./kinds";
import { AttachmentListHost } from "./list-host";
import { AttachmentSummary } from "./summary";
import type { AttachmentEntry } from "./types";

export type { AttachmentEntry } from "./types";
export { CHIP_HEIGHT as ATTACHMENT_LINE_HEIGHT } from "./chip";

/**
 * A message's attachments, in a draft and once it is sent, on one line that is always one chip
 * tall. One attachment is a chip. Several are chips side by side while they all fit the line, and
 * one summary that opens the full list once they would not. Nothing about the width is fixed: a
 * wider chat or composer shows more chips, and narrowing it folds them into the summary.
 *
 * `availableWidth` is the room a sent message's line may take, which its bubble cannot give since
 * the bubble hugs the line. Without it the line fills the width of its parent, as the composer's does.
 */
export function CompactAttachments({
  entries,
  disabled = false,
  availableWidth,
  listPlacement = "bottom-start",
}: {
  entries: readonly AttachmentEntry[];
  disabled?: boolean;
  availableWidth?: number;
  /** Where the list opens from the summary on a wide screen. */
  listPlacement?: ComboboxDesktopPlacement;
}) {
  const [viewedImage, setViewedImage] = useState<AttachmentMetadata | null>(null);
  const viewedImageSource = useMemo<ImageLightboxSource | null>(
    () => (viewedImage ? { type: "attachment", metadata: viewedImage } : null),
    [viewedImage],
  );
  const closeViewer = useCallback(() => setViewedImage(null), []);
  const openEntry = useCallback((entry: AttachmentEntry) => {
    openAttachmentEntry(entry, setViewedImage);
  }, []);

  if (entries.length === 0) return null;
  return (
    <>
      {entries.length === 1 ? (
        <AttachmentLine availableWidth={availableWidth}>
          <AttachmentChips entries={entries} disabled={disabled} onOpen={openEntry} />
        </AttachmentLine>
      ) : (
        <SeveralAttachments
          entries={entries}
          disabled={disabled}
          availableWidth={availableWidth}
          listPlacement={listPlacement}
          onViewImage={setViewedImage}
        />
      )}
      <AttachmentLightbox source={viewedImageSource} onClose={closeViewer} />
    </>
  );
}

/** Opens what an entry points at: an image in the viewer, anything else by its own action. */
function openAttachmentEntry(
  entry: AttachmentEntry,
  viewImage: (metadata: AttachmentMetadata) => void,
  beforeRun?: () => void,
) {
  const { open } = entry;
  if (open === null) return;
  if (open.type === "image") {
    viewImage(open.metadata);
    return;
  }
  beforeRun?.();
  open.run();
}

/** The one-chip-tall line every representation sits in, so the row never changes height. */
function AttachmentLine({
  availableWidth,
  lineRef,
  children,
}: {
  availableWidth: number | undefined;
  lineRef?: React.RefObject<View | null>;
  children: ReactNode;
}) {
  const style = useMemo(
    () =>
      availableWidth === undefined ? styles.line : [styles.lineHugs, { maxWidth: availableWidth }],
    [availableWidth],
  );
  return (
    <View ref={lineRef} style={style} testID="attachment-line">
      {children}
    </View>
  );
}

/**
 * Several attachments: chips if they fit the line, the summary if they would wrap. A copy of the
 * chips, wrapping and unseen, is laid out at the line's full width. Its height says which: one
 * chip tall means every chip fits on one line, equal widths included.
 *
 * The line shows nothing until that first measurement, so a set that does not fit never flashes
 * as chips. It exists only while there are several attachments, so the list's open state ends
 * with them rather than reopening when more arrive.
 */
function SeveralAttachments({
  entries,
  disabled,
  availableWidth,
  listPlacement,
  onViewImage,
}: {
  entries: readonly AttachmentEntry[];
  disabled: boolean;
  availableWidth: number | undefined;
  listPlacement: ComboboxDesktopPlacement;
  onViewImage: (metadata: AttachmentMetadata) => void;
}) {
  const { t } = useTranslation();
  const lineRef = useRef<View>(null);
  const [wraps, setWraps] = useState<boolean | null>(null);
  const [isListOpen, setIsListOpen] = useState(false);
  const countLabel = t("composer.queue.attachmentCount", { count: entries.length });
  const kindsLabel = useMemo(
    () => describeKinds(entries, (count) => t("composer.attachments.kindImage", { count })),
    [entries, t],
  );

  const handleMeasured = useCallback((event: LayoutChangeEvent) => {
    setWraps(event.nativeEvent.layout.height > CHIP_HEIGHT * 1.5);
  }, []);
  const closeList = useCallback(() => setIsListOpen(false), []);
  const openList = useCallback(() => setIsListOpen(true), []);
  const openEntry = useCallback(
    (entry: AttachmentEntry) => {
      // The list stays open beneath the viewer, so closing the image returns to it. Whatever else
      // an attachment opens belongs to the screen beneath the list.
      openAttachmentEntry(entry, onViewImage, closeList);
    },
    [closeList, onViewImage],
  );
  const openChip = useCallback(
    (entry: AttachmentEntry) => openAttachmentEntry(entry, onViewImage),
    [onViewImage],
  );
  const probeStyle = useMemo(
    () => [
      styles.probe,
      availableWidth === undefined ? styles.probeFills : { width: availableWidth },
    ],
    [availableWidth],
  );

  return (
    <AttachmentLine availableWidth={availableWidth} lineRef={lineRef}>
      <View
        style={probeStyle}
        onLayout={handleMeasured}
        pointerEvents="none"
        aria-hidden
        importantForAccessibility="no-hide-descendants"
      >
        <AttachmentChips entries={entries} disabled onOpen={openChip} measuring />
      </View>
      {wraps === false ? (
        <AttachmentChips entries={entries} disabled={disabled} onOpen={openChip} />
      ) : null}
      {wraps === true ? (
        <>
          <AttachmentSummary
            entries={entries}
            countLabel={countLabel}
            kindsLabel={kindsLabel}
            fill={availableWidth === undefined}
            onPress={openList}
          />
          <AttachmentListHost
            visible={isListOpen}
            onClose={closeList}
            title={countLabel}
            entries={entries}
            disabled={disabled}
            onOpen={openEntry}
            anchorRef={lineRef}
            placement={listPlacement}
          />
        </>
      ) : null}
    </AttachmentLine>
  );
}

const styles = StyleSheet.create(() => {
  const line = {
    height: CHIP_HEIGHT,
    flexDirection: "row",
  } as const;
  return {
    line: { ...line, alignSelf: "stretch" },
    lineHugs: { ...line, alignSelf: "flex-start" },
    probe: { position: "absolute", top: 0, opacity: 0 },
    probeFills: { left: 0, right: 0 },
  };
});
