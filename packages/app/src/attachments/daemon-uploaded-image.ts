import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createAssistantImageAcquisitionCache } from "@/assistant-image/acquisition-cache";
import {
  retainAttachmentForGarbageCollection,
  retainPinnedUploadAttachmentId,
} from "@/attachments/gc-retention";
import { findExistingAttachment, persistAttachmentFromBytes } from "@/attachments/service";
import type { AttachmentMetadata } from "@/attachments/types";
import { buildDaemonUploadAttachmentId } from "@/attachments/utils";
import { resolveFilePreviewReadTarget } from "@/file-explorer/preview-target";
import type { DaemonUploadedImageAttachment } from "@/types/stream";

const uploadedImageCache = createAssistantImageAcquisitionCache<AttachmentMetadata>({
  capacity: 200,
  onRetain: (attachment) => retainAttachmentForGarbageCollection(attachment.id),
});

export function buildCacheKey(serverId: string | undefined, image: DaemonUploadedImageAttachment): string {
  return [serverId ?? "local", image.id, image.path].join("\u0000");
}

export function acquireDaemonUploadedImage(input: {
  image: DaemonUploadedImageAttachment;
  client: Pick<DaemonClient, "readFile">;
  serverId?: string;
}) {
  const { client, image, serverId } = input;
      const target = resolveFilePreviewReadTarget({ path: image.path });
      if (!target) {
        throw new Error("Invalid uploaded image path.");
      }
      const cacheKey = buildCacheKey(serverId, image);
      const localId = buildDaemonUploadAttachmentId(serverId, image.id);
      return uploadedImageCache.acquireRetained(cacheKey, async () => {
        const existing = await findExistingAttachment({
          id: localId,
          mimeType: image.mimeType,
          fileName: image.fileName,
        });
        if (
          existing &&
          (image.size <= 0 || existing.byteSize == null || existing.byteSize === image.size)
        ) {
          void retainPinnedUploadAttachmentId(existing.id);
          return existing;
        }
        const file = await client.readFile(target.cwd, target.path);
        const persisted = await persistAttachmentFromBytes({
          id: localId,
          bytes: file.bytes,
          mimeType: image.mimeType || file.mime,
          fileName: image.fileName,
        });
        void retainPinnedUploadAttachmentId(persisted.id);
        return persisted;
      });
}
export async function acquireUserMessageImage(input: {
  image: AttachmentMetadata | DaemonUploadedImageAttachment;
  client: Pick<DaemonClient, "readFile">;
  serverId?: string;
}): Promise<AttachmentMetadata> {
  if (input.image.storageType !== "daemon-upload") return input.image;
  const retained = acquireDaemonUploadedImage({ ...input, image: input.image });
  try {
    return await retained.promise;
  } finally {
    retained.release();
  }
}
