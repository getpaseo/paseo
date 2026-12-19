import { useEffect, useMemo, useRef, useState } from "react";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { acquireDaemonUploadedImage, buildCacheKey } from "./daemon-uploaded-image";
import type { AttachmentMetadata } from "@/attachments/types";
import type { DaemonUploadedImageAttachment } from "@/types/stream";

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
      const cacheKey = buildCacheKey(serverId, image);
      const retained = acquireDaemonUploadedImage({ client, image, serverId });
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
