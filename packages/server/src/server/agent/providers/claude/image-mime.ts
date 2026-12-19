export type ClaudeNativeImageMimeType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

const NATIVE_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
]);

// The Claude API accepts only the native types. The Claude Code CLI decodes AVIF/HEIF itself
// through the operating system's image codec, which is only reliable on macOS.
const OS_DECODED_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  "image/avif",
  "image/heic",
  "image/heif",
]);

export function isClaudeNativeImageMimeType(value: string): value is ClaudeNativeImageMimeType {
  return NATIVE_IMAGE_MIME_TYPES.has(value);
}

export function isClaudeSendableImageMimeType(
  value: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return (
    isClaudeNativeImageMimeType(value) ||
    (platform === "darwin" && OS_DECODED_IMAGE_MIME_TYPES.has(value))
  );
}
