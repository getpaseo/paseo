import { i18n } from "@/i18n/i18next";

const FILE_UPLOAD_MAX_MEGABYTES = 50;

/** Largest file the app sends through `client.uploadFile`. */
export const FILE_UPLOAD_MAX_BYTES = FILE_UPLOAD_MAX_MEGABYTES * 1024 * 1024;

export const FILE_UPLOAD_MAX_LABEL = `${FILE_UPLOAD_MAX_MEGABYTES}MB`;

export function formatFileTooLargeMessage(fileName: string): string {
  return i18n.t("composer.errors.fileTooLarge", { size: FILE_UPLOAD_MAX_LABEL, fileName });
}

export class FileUploadTooLargeError extends Error {
  constructor(readonly fileName: string) {
    super(formatFileTooLargeMessage(fileName));
    this.name = "FileUploadTooLargeError";
  }
}

export function createFileTooLargeError(fileName: string): FileUploadTooLargeError {
  return new FileUploadTooLargeError(fileName);
}

/** Largest audio file the app sends for a model to hear; the daemon enforces the same cap. */
export const AUDIO_UPLOAD_MAX_BYTES = 25 * 1024 * 1024;
