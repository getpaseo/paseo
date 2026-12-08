/** Largest file the app sends through `client.uploadFile`. */
export const FILE_UPLOAD_MAX_BYTES = 50 * 1024 * 1024;

export class FileSizeLimitError extends Error {
  constructor() {
    super("File exceeds the read limit.");
  }
}
