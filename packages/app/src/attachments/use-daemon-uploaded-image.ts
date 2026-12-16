import { useEffect, useMemo, useRef, useState } from "react";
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

function buildCacheKey(serverId: string | undefined, image: DaemonUploadedImageAttachment): string {
  return [serverId ?? "local", image.id, image.path].join("\u0000");
}

/**
 * Loads daemon-stored uploaded images through `client.readFile` (binary chunked stream),
 * persists them into the local attachment store, and retains them in a bounded LRU cache so
 * timeline reloads and cross-device views render thumbnails and lightbox previews cleanly.
 * Each entry is null until that image has loaded.
 */
export function useDaemonUploadedImages(input: {
  images: readonly DaemonUploadedImageAttachment[];
  client?: Pick<DaemonClient, "readFile"> | null;
  serverId?: string;
}): (AttachmentMetadata | null)[] {
  const { images, client, serverId } = input;
  const cacheKeys = images.map((image) => buildCacheKey(serverId, image));
  const cacheKeySignature = cacheKeys.join("\u0001");
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const [resolved, setResolved] = useState<Record<string, AttachmentMetadata>>({});

  useEffect(() => {
    if (!client) {
      return;
    }

    let cancelled = false;
    const releases: (() => void)[] = [];
    for (const image of imagesRef.current) {
      const target = resolveFilePreviewReadTarget({ path: image.path });
      if (!target) {
        continue;
      }
      const cacheKey = buildCacheKey(serverId, image);
      const localId = buildDaemonUploadAttachmentId(serverId, image.id);
      const retained = uploadedImageCache.acquireRetained(cacheKey, async () => {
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
      releases.push(retained.release);

      void retained.promise
        .then((metadata) => {
          if (!cancelled) {
            setResolved((current) => ({ ...current, [cacheKey]: metadata }));
          }
          return undefined;
        })
        .catch((error) => {
          console.warn("[attachments] Failed to load uploaded user message image", {
            id: image.id,
            path: image.path,
            error,
          });
        });
    }

    return () => {
      cancelled = true;
      for (const release of releases) {
        release();
      }
    };
  }, [cacheKeySignature, client, serverId]);

  return cacheKeys.map((cacheKey) => resolved[cacheKey] ?? null);
}

export function useDaemonUploadedImage(input: {
  image: DaemonUploadedImageAttachment;
  client?: Pick<DaemonClient, "readFile"> | null;
  serverId?: string;
}): AttachmentMetadata | null {
  const images = useMemo(() => [input.image], [input.image]);
  return (
    useDaemonUploadedImages({ images, client: input.client, serverId: input.serverId })[0] ?? null
  );
}
