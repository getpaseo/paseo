import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { AttachmentLightbox, type ImageLightboxSource } from "@/components/attachment-lightbox";
import type { AttachmentMetadata } from "@/attachments/types";
import { AttachmentChip } from "./chip";
import { describeKinds } from "./kinds";
import { AttachmentList } from "./list";
import { AttachmentSummary } from "./summary";
import type { AttachmentEntry } from "./types";

export type { AttachmentEntry } from "./types";

const SHEET_CONTENT = { padding: 0, gap: 0 };

/**
 * A phone's view of a message's attachments, in a draft and once it is sent: one attachment is a
 * chip, and several are one summary line that opens the full list in a sheet. The line takes the
 * same room however many attachments there are, so the text beside it keeps its space.
 */
export function CompactAttachments({
  entries,
  disabled = false,
  fill = false,
}: {
  entries: readonly AttachmentEntry[];
  disabled?: boolean;
  /** Fill the width of the surface, as in the composer, rather than hug the content. */
  fill?: boolean;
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

  const [only] = entries;
  if (!only) return null;
  return (
    <>
      {entries.length === 1 ? (
        <AttachmentChip entry={only} disabled={disabled} onOpen={openEntry} />
      ) : (
        <AttachmentSummaryWithList
          entries={entries}
          disabled={disabled}
          fill={fill}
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

/**
 * The summary line and the sheet it opens. It exists only while there are several attachments,
 * so the sheet's open state ends with them rather than reopening when more arrive.
 */
function AttachmentSummaryWithList({
  entries,
  disabled,
  fill,
  onViewImage,
}: {
  entries: readonly AttachmentEntry[];
  disabled: boolean;
  fill: boolean;
  onViewImage: (metadata: AttachmentMetadata) => void;
}) {
  const { t } = useTranslation();
  const [isListOpen, setIsListOpen] = useState(false);
  const countLabel = t("composer.queue.attachmentCount", { count: entries.length });
  const kindsLabel = useMemo(
    () => describeKinds(entries, (count) => t("composer.attachments.kindImage", { count })),
    [entries, t],
  );
  const header = useMemo(() => ({ title: countLabel }), [countLabel]);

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

  return (
    <>
      <AttachmentSummary
        entries={entries}
        countLabel={countLabel}
        kindsLabel={kindsLabel}
        fill={fill}
        onPress={openList}
      />
      <AdaptiveModalSheet
        visible={isListOpen}
        onClose={closeList}
        header={header}
        contentStyle={SHEET_CONTENT}
        testID="attachment-sheet"
      >
        <AttachmentList entries={entries} disabled={disabled} onOpen={openEntry} />
      </AdaptiveModalSheet>
    </>
  );
}
