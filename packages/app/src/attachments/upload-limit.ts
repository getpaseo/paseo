/** Largest file the app sends through `client.uploadFile`. */
export const FILE_UPLOAD_MAX_BYTES = 50 * 1024 * 1024;

/** Largest audio file the app sends for a model to hear; the daemon enforces the same cap. */
export const AUDIO_UPLOAD_MAX_BYTES = 25 * 1024 * 1024;
