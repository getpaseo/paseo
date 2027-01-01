export interface RasterImageDimensions {
  width: number;
  height: number;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const IHDR_TAG = [0x49, 0x48, 0x44, 0x52];
const IEND_TAG = [0x49, 0x45, 0x4e, 0x44];
const GIF_SIGNATURE = [0x47, 0x49, 0x46, 0x38];
const RIFF_SIGNATURE = [0x52, 0x49, 0x46, 0x46];
const WEBP_SIGNATURE = [0x57, 0x45, 0x42, 0x50];

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function matchesAt(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
  if (offset < 0 || offset + expected.length > bytes.length) {
    return false;
  }
  for (let i = 0; i < expected.length; i += 1) {
    if (bytes[offset + i] !== expected[i]) {
      return false;
    }
  }
  return true;
}

function parsePngDimensions(bytes: Uint8Array): RasterImageDimensions | null {
  // Minimum valid PNG: 8-byte signature + 25-byte IHDR chunk + 12-byte IEND chunk = 45 bytes.
  if (bytes.length < 45) {
    return null;
  }
  if (!matchesAt(bytes, 0, PNG_SIGNATURE) || !matchesAt(bytes, 12, IHDR_TAG)) {
    return null;
  }
  // Confirm IEND chunk marker is present near the end so truncated PNGs fall back to decoder validation.
  const searchStart = Math.max(33, bytes.length - 32);
  let hasIend = false;
  for (let i = bytes.length - 8; i >= searchStart; i -= 1) {
    if (matchesAt(bytes, i, IEND_TAG)) {
      hasIend = true;
      break;
    }
  }
  if (!hasIend) {
    return null;
  }
  const view = viewOf(bytes);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  return width > 0 && height > 0 ? { width, height } : null;
}

function isJpegStartOfFrame(marker: number): boolean {
  if (marker < 0xc0 || marker > 0xcf) {
    return false;
  }
  return marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function parseJpegDimensions(bytes: Uint8Array): RasterImageDimensions | null {
  if (bytes.length < 14 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return null;
  }
  // Confirm JPEG EOI marker (0xFF 0xD9) is present near the end so truncated JPEGs fall back.
  const eoiSearchStart = Math.max(2, bytes.length - 16);
  let hasEoi = false;
  for (let i = bytes.length - 2; i >= eoiSearchStart; i -= 1) {
    if (bytes[i] === 0xff && bytes[i + 1] === 0xd9) {
      hasEoi = true;
      break;
    }
  }
  if (!hasEoi) {
    return null;
  }
  const view = viewOf(bytes);
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      return null;
    }
    const marker = bytes[offset + 1]!;
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) {
      return null;
    }
    const length = view.getUint16(offset + 2, false);
    if (length < 2) {
      return null;
    }
    if (isJpegStartOfFrame(marker)) {
      if (offset + 9 > bytes.length) {
        return null;
      }
      const height = view.getUint16(offset + 5, false);
      const width = view.getUint16(offset + 7, false);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    offset += 2 + length;
  }
  return null;
}

function parseGifDimensions(bytes: Uint8Array): RasterImageDimensions | null {
  // Minimum complete GIF: 6-byte header + 7-byte logical screen descriptor + 1-byte trailer (0x3B).
  if (
    bytes.length < 14 ||
    !matchesAt(bytes, 0, GIF_SIGNATURE) ||
    bytes[bytes.length - 1] !== 0x3b
  ) {
    return null;
  }
  const version = bytes[4];
  if ((version !== 0x37 && version !== 0x39) || bytes[5] !== 0x61) {
    return null;
  }
  const view = viewOf(bytes);
  const width = view.getUint16(6, true);
  const height = view.getUint16(8, true);
  return width > 0 && height > 0 ? { width, height } : null;
}

function parseWebpDimensions(bytes: Uint8Array): RasterImageDimensions | null {
  if (
    bytes.length < 30 ||
    !matchesAt(bytes, 0, RIFF_SIGNATURE) ||
    !matchesAt(bytes, 8, WEBP_SIGNATURE)
  ) {
    return null;
  }
  const view = viewOf(bytes);
  const declaredRiffEnd = view.getUint32(4, true) + 8;
  if (declaredRiffEnd < 30 || declaredRiffEnd > bytes.length) {
    return null;
  }
  const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
  if (chunk === "VP8 ") {
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) {
      return null;
    }
    const width = view.getUint16(26, true) & 0x3fff;
    const height = view.getUint16(28, true) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === "VP8L") {
    if (bytes[20] !== 0x2f) {
      return null;
    }
    const packed = view.getUint32(21, true);
    const width = (packed & 0x3fff) + 1;
    const height = ((packed >>> 14) & 0x3fff) + 1;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === "VP8X") {
    const width = (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)) + 1;
    const height = (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)) + 1;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

/**
 * Reads positive raster dimensions directly from image header bytes without decoding pixels.
 * Returns null for unsupported or malformed payloads so callers can fall back to platform decoding.
 */
export function parseRasterImageDimensions(bytes: Uint8Array): RasterImageDimensions | null {
  return (
    parsePngDimensions(bytes) ??
    parseJpegDimensions(bytes) ??
    parseGifDimensions(bytes) ??
    parseWebpDimensions(bytes)
  );
}

/**
 * Computes a fast O(1) content fingerprint from byte length plus head, middle, and tail samples.
 * Used alongside path/size/modifiedAt so rewritten files with identical length/mtime still diverge.
 */
export function computeSampledByteFingerprint(bytes: Uint8Array): string {
  let hash = 2166136261;
  const mix = (value: number) => {
    hash ^= value & 0xff;
    hash = Math.imul(hash, 16777619);
  };
  const len = bytes.byteLength;
  mix(len);
  mix(len >>> 8);
  mix(len >>> 16);
  mix(len >>> 24);

  if (len <= 192) {
    for (let i = 0; i < len; i += 1) {
      mix(bytes[i]!);
    }
  } else {
    const mid = (len >>> 1) - 32;
    const tail = len - 64;
    for (let i = 0; i < 64; i += 1) mix(bytes[i]!);
    for (let i = 0; i < 64; i += 1) mix(bytes[mid + i]!);
    for (let i = 0; i < 64; i += 1) mix(bytes[tail + i]!);
  }
  return (hash >>> 0).toString(36);
}
