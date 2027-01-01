import { resolveRasterImageMimeType } from "@/attachments/file-types";
import { holdSavedAttachments, persistAttachmentFromFileUri } from "@/attachments/service";
import { getFileNameFromPath } from "@/attachments/utils";
import type { ImageAttachment } from "@/composer/types";
import type { DroppedPathItem, FileDropSink } from "./types";

export interface DroppedPathInput {
  path?: string;
  isDirectory?: boolean;
}

export type PersistImageFromFileUri = (input: {
  uri: string;
  mimeType: string;
  fileName?: string | null;
}) => Promise<ImageAttachment>;

/**
 * Normalizes raw OS file-drop entries into typed `DroppedPathItem`s in a single pass,
 * skipping blank or missing paths.
 */
export function normalizeDroppedPaths(items: readonly DroppedPathInput[]): DroppedPathItem[] {
  const normalized: DroppedPathItem[] = [];
  for (const item of items) {
    if (typeof item.path !== "string" || item.path.trim().length === 0) {
      continue;
    }
    normalized.push(
      item.isDirectory === true
        ? { kind: "desktop-path", path: item.path, isDirectory: true }
        : { kind: "desktop-path", path: item.path },
    );
  }
  return normalized;
}

export async function deliverDroppedPaths(input: {
  items: readonly DroppedPathItem[];
  sink: FileDropSink;
  persistImage?: PersistImageFromFileUri;
  onError?: (error: unknown) => void;
}): Promise<void> {
  const { items, sink, persistImage = persistAttachmentFromFileUri } = input;
  if (items.length === 0) {
    return;
  }

  if (sink.onGenericFiles) {
    sink.onGenericFiles([...items]);
  }

  const onFiles = sink.onFiles;
  if (!onFiles) {
    return;
  }

  const rasterImages: Array<{ path: string; mimeType: string }> = [];
  for (const item of items) {
    if (item.isDirectory) {
      continue;
    }
    const mimeType = resolveRasterImageMimeType({ path: item.path });
    if (mimeType) {
      rasterImages.push({ path: item.path, mimeType });
    }
  }
  if (rasterImages.length === 0) {
    return;
  }

  try {
    await holdSavedAttachments(async () => {
      const attachments = await Promise.all(
        rasterImages.map(({ path, mimeType }) =>
          persistImage({
            uri: path,
            mimeType,
            fileName: getFileNameFromPath(path),
          }),
        ),
      );
      if (attachments.length === 0) {
        return;
      }
      // Use the sink captured at drop time, not a fresh getSink() — routing belongs to the
      // composer the user dropped on. No post-persist busy re-check: a mixed drop's own generic
      // upload flips the busy flag, and re-checking would discard the image from the same drop.
      onFiles(attachments);
    });
  } catch (error) {
    if (input.onError) {
      input.onError(error);
    } else {
      console.error("[file-drop] Failed to persist dropped files:", error);
    }
  }
}
