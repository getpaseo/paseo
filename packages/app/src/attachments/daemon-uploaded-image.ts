import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createAssistantImageAcquisitionCache } from "@/assistant-image/acquisition-cache";
import { retainAttachmentForGarbageCollection } from "@/attachments/gc-retention";
import { persistAttachmentFromBytes } from "@/attachments/service";
import type { AttachmentMetadata } from "@/attachments/types";
import { resolveFilePreviewReadTarget } from "@/file-explorer/preview-target";
import type { DaemonUploadedImageAttachment } from "@/types/stream";

type UploadedImageSource = Pick<
  DaemonUploadedImageAttachment,
  "id" | "path" | "mimeType" | "fileName"
>;

const uploadedImageCache = createAssistantImageAcquisitionCache<AttachmentMetadata>({
  capacity: 200,
  onRetain: (attachment) => retainAttachmentForGarbageCollection(attachment.id),
});

export function daemonUploadedImageCacheKey(
  serverId: string | undefined,
  image: Pick<UploadedImageSource, "id" | "path">,
): string {
  return [serverId ?? "local", image.id, image.path].join("\u0000");
}

function buildLocalAttachmentId(serverId: string | undefined, uploadId: string): string {
  const safeServer = (serverId ?? "local").replace(/[^a-zA-Z0-9_-]/g, "_");
  const safeUpload = uploadId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `daemon-upload-${safeServer}-${safeUpload}`;
}

export function acquireDaemonUploadedImage(input: {
  image: UploadedImageSource;
  client: Pick<DaemonClient, "readFile">;
  serverId?: string;
}) {
  const { client, image, serverId } = input;
  return uploadedImageCache.acquireRetained(
    daemonUploadedImageCacheKey(serverId, image),
    async () => {
      const target = resolveFilePreviewReadTarget({ path: image.path });
      if (!target) throw new Error("Invalid uploaded image path.");
      const file = await client.readFile(target.cwd, target.path);
      return await persistAttachmentFromBytes({
        id: buildLocalAttachmentId(serverId, image.id),
        bytes: file.bytes,
        mimeType: image.mimeType || file.mime,
        fileName: image.fileName,
      });
    },
  );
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
