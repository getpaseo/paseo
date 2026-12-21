import { isRasterImagePath, resolveRasterImageMimeType } from "@/attachments/file-types";
import { persistAttachmentFromFileUri } from "@/attachments/service";
import { getFileNameFromPath } from "@/attachments/utils";
import type { ImageAttachment } from "@/composer/types";
import type { DroppedPathItem, FileDropSink } from "./types";

export interface DroppedPathInput {
  path: string;
  isDirectory?: boolean;
}

export type PersistImageFromFileUri = (input: {
  uri: string;
  mimeType: string;
  fileName?: string | null;
}) => Promise<ImageAttachment>;

export async function deliverDroppedPaths(input: {
  items: readonly DroppedPathInput[];
  sink: FileDropSink;
  persistImage?: PersistImageFromFileUri;
  onError?: (error: unknown) => void;
}): Promise<void> {
  const { sink, persistImage = persistAttachmentFromFileUri } = input;
  const normalizedItems = input.items.filter((item) => item.path.trim().length > 0);
  if (normalizedItems.length === 0) {
    return;
  }

  const droppedItems: DroppedPathItem[] = normalizedItems.map((item) =>
    item.isDirectory
      ? { kind: "desktop-path", path: item.path, isDirectory: true }
      : { kind: "desktop-path", path: item.path },
  );

  if (sink.onGenericFiles) {
    sink.onGenericFiles(droppedItems);
  }

  const onFiles = sink.onFiles;
  const imageItems = onFiles
    ? normalizedItems.filter((item) => !item.isDirectory && isRasterImagePath(item.path))
    : [];
  if (!onFiles || imageItems.length === 0) {
    return;
  }

  try {
    const attachments = await Promise.all(
      imageItems.map(async (item) => {
        const mimeType = resolveRasterImageMimeType({ path: item.path });
        if (!mimeType) {
          throw new Error(`Unsupported image type for '${item.path}'.`);
        }
        return await persistImage({
          uri: item.path,
          mimeType,
          fileName: getFileNameFromPath(item.path),
        });
      }),
    );
    if (attachments.length === 0) {
      return;
    }
    // Use the sink captured at drop time, not a fresh getSink() — routing belongs to the
    // composer the user dropped on. No post-persist busy re-check: a mixed drop's own generic
    // upload flips the busy flag, and re-checking would discard the image from the same drop.
    onFiles(attachments);
  } catch (error) {
    if (input.onError) {
      input.onError(error);
    } else {
      console.error("[file-drop] Failed to persist dropped files:", error);
    }
  }
}
