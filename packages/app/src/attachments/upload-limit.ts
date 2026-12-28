import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { i18n } from "@/i18n/i18next";

const RELAY_UPLOAD_MAX_MEGABYTES = 50;

/** Largest file the app uploads over a relay connection. Other connections have no limit. */
export const RELAY_UPLOAD_MAX_BYTES = RELAY_UPLOAD_MAX_MEGABYTES * 1024 * 1024;

/** The largest file to upload through `client`, or null when its connection sets no limit. */
export function getUploadMaxBytes(client: Pick<DaemonClient, "isRelayed"> | null): number | null {
  return client?.isRelayed ? RELAY_UPLOAD_MAX_BYTES : null;
}

export function formatFileTooLargeMessage(fileName: string): string {
  return i18n.t("composer.errors.relayFileTooLarge", {
    size: `${RELAY_UPLOAD_MAX_MEGABYTES}MB`,
    fileName,
  });
}

export class FileUploadTooLargeError extends Error {
  constructor(readonly fileName: string) {
    super(formatFileTooLargeMessage(fileName));
    this.name = "FileUploadTooLargeError";
  }
}

/** `maxBytes` is null when the connection sets no upload limit. */
export function assertUploadSize(input: {
  fileName: string;
  size: number;
  maxBytes: number | null;
}): void {
  if (input.maxBytes !== null && input.size > input.maxBytes) {
    throw new FileUploadTooLargeError(input.fileName);
  }
}
