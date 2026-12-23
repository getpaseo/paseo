import { MAX_RELAY_UPLOAD_BYTES, MAX_UPLOADED_IMAGE_BYTES } from "@getpaseo/protocol/upload-limits";
import { i18n } from "@/i18n/i18next";

/** A cap on an upload. The reason picks the message, because the way around it differs. */
export interface UploadLimit {
  reason: "relay" | "image";
  maxBytes: number;
}

/** Images become part of the prompt, so the host caps them on every connection. */
export const IMAGE_UPLOAD_LIMIT: UploadLimit = {
  reason: "image",
  maxBytes: MAX_UPLOADED_IMAGE_BYTES,
};

/** The cap on a file upload through this client; null when its connection has none. */
export function fileUploadLimit(client: { crossesRelay: boolean }): UploadLimit | null {
  return client.crossesRelay ? { reason: "relay", maxBytes: MAX_RELAY_UPLOAD_BYTES } : null;
}

export function formatFileTooLargeMessage(fileName: string, limit: UploadLimit): string {
  const size = `${limit.maxBytes / (1024 * 1024)}MB`;
  if (limit.reason === "relay") {
    return i18n.t("composer.errors.fileTooLargeOverRelay", { fileName, size });
  }
  return i18n.t("composer.errors.fileTooLarge", { fileName, size });
}

export class FileUploadTooLargeError extends Error {
  constructor(
    readonly fileName: string,
    limit: UploadLimit,
  ) {
    super(formatFileTooLargeMessage(fileName, limit));
    this.name = "FileUploadTooLargeError";
  }
}

export function assertWithinUploadLimit(
  fileName: string,
  size: number,
  limit: UploadLimit | null,
): void {
  if (limit && size > limit.maxBytes) {
    throw new FileUploadTooLargeError(fileName, limit);
  }
}
