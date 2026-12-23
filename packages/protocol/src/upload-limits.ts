/**
 * Largest file upload over the relay. The app checks it before reading a file, and the daemon
 * refuses a larger one. Direct connections have no upload limit.
 */
export const MAX_RELAY_UPLOAD_BYTES = 50 * 1024 * 1024;

/** Largest uploaded image the daemon reads back into a prompt, on any connection. */
export const MAX_UPLOADED_IMAGE_BYTES = 50 * 1024 * 1024;
