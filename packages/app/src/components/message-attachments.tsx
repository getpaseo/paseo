import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import { getAgentAttachmentPillContent } from "@/attachments/attachment-pill-content";
import { useDaemonUploadedImages } from "@/attachments/use-daemon-uploaded-image";
import { CompactAttachments, type AttachmentEntry } from "@/components/compact-attachments";
import { contentEntry, fileKind, imageEntry } from "@/components/compact-attachments/entries";
import type { DaemonUploadedImageAttachment, UserMessageImageAttachment } from "@/types/stream";

function isDaemonUpload(image: UserMessageImageAttachment): image is DaemonUploadedImageAttachment {
  return image.storageType === "daemon-upload";
}

/** A sent message's images and attachments: see `CompactAttachments`. */
export function CompactMessageAttachments({
  images,
  attachments,
  client,
  serverId,
  availableWidth,
}: {
  images: readonly UserMessageImageAttachment[];
  attachments: readonly AgentAttachment[];
  client?: DaemonClient | null;
  serverId?: string;
  /** The room the line has inside the message's bubble; a lone attachment does not need it. */
  availableWidth?: number;
}) {
  const { t } = useTranslation();
  const uploads = useMemo(() => images.filter(isDaemonUpload), [images]);
  const downloaded = useDaemonUploadedImages({ images: uploads, client, serverId });
  const entries = useMemo(() => {
    const downloadedById = new Map(uploads.map((upload, i) => [upload.id, downloaded[i]]));
    const openLabel = t("composer.attachments.openImage");
    const untitled = t("composer.attachments.untitledImage");
    const imageEntries = images.map((image): AttachmentEntry => {
      const metadata = isDaemonUpload(image) ? (downloadedById.get(image.id) ?? null) : image;
      return imageEntry({
        key: `image:${image.id}`,
        metadata,
        fileName: image.fileName,
        mimeType: image.mimeType,
        untitled,
        open: metadata ? { type: "image", metadata } : null,
        openLabel,
        onRemove: null,
        removeLabel: "",
      });
    });
    const attachmentEntries = attachments.map((attachment, index): AttachmentEntry => {
      const content = getAgentAttachmentPillContent(attachment, t);
      return contentEntry({
        key: `${attachment.type}:${"number" in attachment ? attachment.number : index}`,
        content,
        type:
          attachment.type === "text" ? attachment.externalResource?.identifier.trim() : undefined,
        kind:
          attachment.type === "uploaded_file"
            ? fileKind(content.title, content.subtitle)
            : { type: "other", name: content.title },
        open: null,
        openLabel: content.title,
        onRemove: null,
        removeLabel: "",
      });
    });
    return [...imageEntries, ...attachmentEntries];
  }, [attachments, downloaded, images, t, uploads]);
  return <CompactAttachments entries={entries} availableWidth={availableWidth} />;
}
