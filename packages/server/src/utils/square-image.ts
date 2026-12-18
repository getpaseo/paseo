import { getImageDimensions, unwrapIcoPngFrame } from "./project-icon.js";

export const MAX_SQUARE_IMAGE_BYTES = 512 * 1024;
export const MAX_SQUARE_IMAGE_DIMENSION = 1024;

export class InvalidSquareImageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidSquareImageError";
  }
}

export interface ValidatedSquareImage {
  bytes: Buffer;
  data: string;
  mimeType: string;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function detectSquareImageMimeType(buffer: Buffer): string | null {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return "image/png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (buffer.length >= 6) {
    const gifHeader = buffer.toString("ascii", 0, 6);
    if (gifHeader === "GIF87a" || gifHeader === "GIF89a") {
      return "image/gif";
    }
  }
  if (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }
  if (
    buffer.length >= 22 &&
    buffer.readUInt16LE(0) === 0 &&
    buffer.readUInt16LE(2) === 1 &&
    buffer.readUInt16LE(4) > 0
  ) {
    return "image/x-icon";
  }
  return null;
}

/**
 * Validates an uploaded square raster image (`<= 512 KB`, magic-byte PNG/JPEG/GIF/WebP/ICO,
 * no SVG, square `1..1024 px`), unwrapping any PNG-encoded ICO frame.
 */
export function validateSquareImage(
  buffer: Buffer,
  options?: { subject?: string },
): ValidatedSquareImage {
  const subject = options?.subject ?? "Image";
  const subjectLower = subject.toLowerCase();

  if (buffer.length === 0 || buffer.length > MAX_SQUARE_IMAGE_BYTES) {
    throw new InvalidSquareImageError(`${subject} must be 512 KB or smaller`);
  }
  const detected = detectSquareImageMimeType(buffer);
  if (!detected) {
    throw new InvalidSquareImageError(`Unsupported or invalid ${subjectLower} file`);
  }
  const { buffer: normalized, mimeType } = unwrapIcoPngFrame(buffer, detected);
  const size = getImageDimensions(normalized, mimeType);
  if (
    !size ||
    size.width <= 0 ||
    size.width !== size.height ||
    size.width > MAX_SQUARE_IMAGE_DIMENSION
  ) {
    throw new InvalidSquareImageError(
      `${subject} must be a square image up to ${MAX_SQUARE_IMAGE_DIMENSION}×${MAX_SQUARE_IMAGE_DIMENSION}`,
    );
  }
  return {
    bytes: normalized,
    data: normalized.toString("base64"),
    mimeType,
  };
}
