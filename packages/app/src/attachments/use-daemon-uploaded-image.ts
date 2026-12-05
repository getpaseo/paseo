import { useEffect, useState } from "react";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AttachmentMetadata } from "@/attachments/types";
import { acquireDaemonUploadedImage, daemonUploadedImageCacheKey } from "./daemon-uploaded-image";
import type { DaemonUploadedImageAttachment } from "@/types/stream";

/**
 * Loads a daemon-stored uploaded image through `client.readFile` (binary chunked stream),
 * persists it into the local attachment store, and retains it in a bounded LRU cache so
 * timeline reloads and cross-device views render thumbnails and lightbox previews cleanly.
 */
export function useDaemonUploadedImage(input: {
  image: DaemonUploadedImageAttachment;
  client?: Pick<DaemonClient, "readFile"> | null;
  serverId?: string;
}): AttachmentMetadata | null {
  const { image, client, serverId } = input;
  const { id, path, mimeType, fileName } = image;
  const cacheKey = daemonUploadedImageCacheKey(serverId, image);
  const [resolved, setResolved] = useState<{ key: string; metadata: AttachmentMetadata } | null>(
    null,
  );

  useEffect(() => {
    if (!client) {
      return;
    }
    let cancelled = false;
    const retained = acquireDaemonUploadedImage({
      client,
      image: { id, path, mimeType, fileName },
      serverId,
    });

    void retained.promise
      .then((metadata) => {
        if (!cancelled) {
          setResolved({ key: cacheKey, metadata });
        }
        return undefined;
      })
      .catch((error) => {
        console.warn("[attachments] Failed to load uploaded user message image", {
          id,
          path,
          error,
        });
      });

    return () => {
      cancelled = true;
      retained.release();
    };
  }, [cacheKey, client, fileName, id, mimeType, path, serverId]);

  return resolved?.key === cacheKey ? resolved.metadata : null;
}
