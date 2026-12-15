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
  const { t } = useTranslation();
  const [isListOpen, setIsListOpen] = useState(false);
  const [viewedImage, setViewedImage] = useState<AttachmentMetadata | null>(null);
  const viewedImageSource = useMemo<ImageLightboxSource | null>(
    () => (viewedImage ? { type: "attachment", metadata: viewedImage } : null),
    [viewedImage],
  );
  const countLabel = t("composer.queue.attachmentCount", { count: entries.length });
  const kindsLabel = useMemo(
    () => describeKinds(entries, (count) => t("composer.attachments.kindImage", { count })),
    [entries, t],
  );
  const header = useMemo(() => ({ title: countLabel }), [countLabel]);

  const closeList = useCallback(() => setIsListOpen(false), []);
  const openList = useCallback(() => setIsListOpen(true), []);
  const closeViewer = useCallback(() => setViewedImage(null), []);
  const openEntry = useCallback((entry: AttachmentEntry) => {
    const { open } = entry;
    if (open === null) return;
    if (open.type === "image") {
      // The list stays open beneath the viewer, so closing the image returns to it.
      setViewedImage(open.metadata);
      return;
    }
    // Whatever the attachment opens belongs to the screen beneath the list.
    setIsListOpen(false);
    open.run();
  }, []);

  if (entries.length === 0) return null;
  const [only] = entries;
  return (
    <>
      {entries.length === 1 && only ? (
        <AttachmentChip entry={only} disabled={disabled} onOpen={openEntry} />
      ) : (
        <AttachmentSummary
          entries={entries}
          countLabel={countLabel}
          kindsLabel={kindsLabel}
          fill={fill}
          onPress={openList}
        />
      )}
      <AdaptiveModalSheet
        visible={isListOpen && entries.length > 1}
        onClose={closeList}
        header={header}
        contentStyle={SHEET_CONTENT}
        testID="attachment-sheet"
      >
        <AttachmentList entries={entries} disabled={disabled} onOpen={openEntry} />
      </AdaptiveModalSheet>
      <AttachmentLightbox source={viewedImageSource} onClose={closeViewer} />
    </>
  );
}
