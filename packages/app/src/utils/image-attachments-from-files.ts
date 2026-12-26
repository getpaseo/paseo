import type { AttachmentMetadata } from "@/attachments/types";
import { persistAttachmentFromBlob } from "@/attachments/service";
import { resolveRasterImageMimeType } from "@/attachments/file-types";

export type ImageAttachmentFromFile = AttachmentMetadata;

export interface ClipboardImageFile {
  file: File;
  mimeType: string;
}

/**
 * The raster images among pasted files, with the MIME type each is attached as. A file with no
 * MIME type is judged by its name, the same rule `isRasterImageFile` applies to the rest.
 */
export function collectImageFiles(files: readonly File[]): ClipboardImageFile[] {
  return files.flatMap((file) => {
    const mimeType = resolveRasterImageMimeType({ mimeType: file.type, path: file.name });
    return mimeType ? [{ file, mimeType }] : [];
  });
}

export async function filesToImageAttachments(
  files: readonly ClipboardImageFile[],
): Promise<ImageAttachmentFromFile[]> {
  const attachments = await Promise.all(
    files.map(async ({ file, mimeType }) => {
      try {
        return await persistAttachmentFromBlob({
          blob: file,
          mimeType,
          fileName: file.name,
        });
      } catch (error) {
        console.error("[attachments] Failed to persist file attachment", {
          fileName: file.name,
          error,
        });
        return null;
      }
    }),
  );

  return attachments.filter((entry): entry is ImageAttachmentFromFile => entry !== null);
}
