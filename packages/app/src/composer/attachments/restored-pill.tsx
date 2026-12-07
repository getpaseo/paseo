import { useCallback, useMemo, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import {
  AttachmentLabel,
  AttachmentPill,
  AttachmentThumbnail,
  AttachmentThumbnailPlaceholder,
} from "@/components/attachment-pill";
import { getAgentAttachmentPillContent } from "@/attachments/attachment-pill-content";
import type { ComposerAttachment } from "@/attachments/types";
import { useDaemonUploadedImage } from "@/attachments/use-daemon-uploaded-image";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import type { UploadedFileAttachment } from "@getpaseo/protocol/messages";

type RestoredAttachment = Extract<ComposerAttachment, { kind: "agent_attachment" }>;

interface RestoredAttachmentPillProps {
  serverId: string;
  attachment: RestoredAttachment;
  index: number;
  disabled: boolean;
  onOpen: (attachment: ComposerAttachment) => void;
  onRemove: (index: number) => void;
  openImageLabel: string;
  removeImageLabel: string;
}

/** The tray pill for an attachment taken back from a queued message. */
export function RestoredAttachmentPill(props: RestoredAttachmentPillProps): ReactElement {
  const wire = props.attachment.attachment;
  if (wire.type === "uploaded_file" && wire.role === "image") {
    return <RestoredImagePill {...props} upload={wire} />;
  }
  return <RestoredLabelPill {...props} />;
}

/** An image the host holds. It is downloaded to preview it, and sent again by reference. */
function RestoredImagePill({
  serverId,
  upload,
  index,
  disabled,
  onOpen,
  onRemove,
  openImageLabel,
  removeImageLabel,
}: RestoredAttachmentPillProps & { upload: UploadedFileAttachment }): ReactElement {
  const client = useHostRuntimeClient(serverId);
  const image = useMemo(
    () => ({
      id: upload.id,
      fileName: upload.fileName,
      mimeType: upload.mimeType,
      size: upload.size,
      path: upload.path,
      storageType: "daemon-upload" as const,
    }),
    [upload],
  );
  const metadata = useDaemonUploadedImage({ image, client, serverId });
  const handleOpen = useCallback(() => {
    if (metadata) onOpen({ kind: "image", metadata });
  }, [metadata, onOpen]);
  const handleRemove = useCallback(() => onRemove(index), [onRemove, index]);
  return (
    <AttachmentPill
      testID="composer-image-attachment-pill"
      onOpen={handleOpen}
      onRemove={handleRemove}
      openAccessibilityLabel={openImageLabel}
      removeAccessibilityLabel={removeImageLabel}
      disabled={disabled}
    >
      {metadata ? <AttachmentThumbnail metadata={metadata} /> : <AttachmentThumbnailPlaceholder />}
    </AttachmentPill>
  );
}

function RestoredLabelPill({
  attachment,
  index,
  disabled,
  onOpen,
  onRemove,
}: RestoredAttachmentPillProps): ReactElement {
  const { t } = useTranslation();
  const content = getAgentAttachmentPillContent(attachment.attachment, t);
  const handleOpen = useCallback(() => onOpen(attachment), [onOpen, attachment]);
  const handleRemove = useCallback(() => onRemove(index), [onRemove, index]);
  return (
    <AttachmentPill
      testID="composer-restored-attachment-pill"
      onOpen={handleOpen}
      onRemove={handleRemove}
      openAccessibilityLabel={content.title}
      removeAccessibilityLabel={t("composer.attachments.removeAttachment")}
      disabled={disabled}
    >
      <AttachmentLabel icon={content.icon} title={content.title} subtitle={content.subtitle} />
    </AttachmentPill>
  );
}
