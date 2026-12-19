export interface ImageDimensions {
  width: number;
  height: number;
}

export type SupportedRasterMimeType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";
export type IsoBmffImageMimeType = "image/avif" | "image/heic" | "image/heif";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const GIF_SIGNATURE = [0x47, 0x49, 0x46, 0x38];
const RIFF_SIGNATURE = [0x52, 0x49, 0x46, 0x46];

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  if (bytes.length < signature.length) {
    return false;
  }
  return signature.every((byte, index) => bytes[index] === byte);
}

function readPngDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 24) {
    return null;
  }
  const view = viewOf(bytes);
  return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
}

function isStartOfFrame(marker: number): boolean {
  if (marker < 0xc0 || marker > 0xcf) {
    return false;
  }
  // C4 = Huffman table, C8 = JPEG extension, CC = arithmetic coding table.
  return marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function readJpegDimensions(bytes: Uint8Array): ImageDimensions | null {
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
    const length = view.getUint16(offset + 2, false);
    if (length < 2) {
      return null;
    }
    if (isStartOfFrame(marker)) {
      if (offset + 9 > bytes.length) {
        return null;
      }
      return {
        width: view.getUint16(offset + 7, false),
        height: view.getUint16(offset + 5, false),
      };
    }
    offset += 2 + length;
  }
  return null;
}

function readVp8Dimensions(
  bytes: Uint8Array,
  view: DataView,
  dataStart: number,
): ImageDimensions | null {
  if (dataStart + 10 > bytes.length) {
    return null;
  }
  if (
    bytes[dataStart + 3] !== 0x9d ||
    bytes[dataStart + 4] !== 0x01 ||
    bytes[dataStart + 5] !== 0x2a
  ) {
    return null;
  }
  return {
    width: view.getUint16(dataStart + 6, true) & 0x3fff,
    height: view.getUint16(dataStart + 8, true) & 0x3fff,
  };
}

function readVp8lDimensions(
  bytes: Uint8Array,
  view: DataView,
  dataStart: number,
): ImageDimensions | null {
  if (dataStart + 5 > bytes.length || bytes[dataStart] !== 0x2f) {
    return null;
  }
  const packed = view.getUint32(dataStart + 1, true);
  return { width: (packed & 0x3fff) + 1, height: ((packed >>> 14) & 0x3fff) + 1 };
}

function readVp8xDimensions(bytes: Uint8Array, dataStart: number): ImageDimensions | null {
  if (dataStart + 10 > bytes.length) {
    return null;
  }
  const width =
    (bytes[dataStart + 4]! | (bytes[dataStart + 5]! << 8) | (bytes[dataStart + 6]! << 16)) + 1;
  const height =
    (bytes[dataStart + 7]! | (bytes[dataStart + 8]! << 8) | (bytes[dataStart + 9]! << 16)) + 1;
  return { width, height };
}

function readWebpDimensions(bytes: Uint8Array): ImageDimensions | null {
  const view = viewOf(bytes);
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const chunkId = String.fromCharCode(
      bytes[offset]!,
      bytes[offset + 1]!,
      bytes[offset + 2]!,
      bytes[offset + 3]!,
    );
    const chunkSize = view.getUint32(offset + 4, true);
    const dataStart = offset + 8;
    if (chunkId === "VP8 ") return readVp8Dimensions(bytes, view, dataStart);
    if (chunkId === "VP8L") return readVp8lDimensions(bytes, view, dataStart);
    if (chunkId === "VP8X") return readVp8xDimensions(bytes, dataStart);
    offset = dataStart + chunkSize + (chunkSize % 2);
  }
  return null;
}

function readGifDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 10) {
    return null;
  }
  const view = viewOf(bytes);
  return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
}

function readBmpDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 26) {
    return null;
  }
  const view = viewOf(bytes);
  if (view.getUint32(14, true) === 12) {
    return { width: view.getUint16(18, true), height: view.getUint16(20, true) };
  }
  return {
    width: Math.abs(view.getInt32(18, true)),
    height: Math.abs(view.getInt32(22, true)),
  };
}

export function isWebp(bytes: Uint8Array): boolean {
  return (
    startsWith(bytes, RIFF_SIGNATURE) &&
    bytes.length >= 12 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  );
}

function isAnimatedWebp(bytes: Uint8Array): boolean {
  if (!isWebp(bytes) || bytes.length < 21) {
    return false;
  }
  const chunkId = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
  // VP8X flags bit 1 indicates animation.
  return chunkId === "VP8X" && (bytes[20]! & 0x02) !== 0;
}

export function isAnimatedContainer(bytes: Uint8Array): boolean {
  return startsWith(bytes, GIF_SIGNATURE) || isAnimatedWebp(bytes);
}

const AVIF_BRANDS = new Set(["avif", "avis"]);
const HEIC_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis"]);
const HEIF_BRANDS = new Set(["mif1", "msf1"]);

function sniffIsoBmffImageMimeType(bytes: Uint8Array): IsoBmffImageMimeType | null {
  if (bytes.length < 12 || String.fromCharCode(...bytes.subarray(4, 8)) !== "ftyp") {
    return null;
  }
  const brand = String.fromCharCode(...bytes.subarray(8, 12));
  if (AVIF_BRANDS.has(brand)) return "image/avif";
  if (HEIC_BRANDS.has(brand)) return "image/heic";
  if (HEIF_BRANDS.has(brand)) return "image/heif";
  return null;
}

export function sniffRasterMimeType(
  bytes: Uint8Array,
): SupportedRasterMimeType | IsoBmffImageMimeType | null {
  if (startsWith(bytes, PNG_SIGNATURE)) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (startsWith(bytes, GIF_SIGNATURE)) return "image/gif";
  if (isWebp(bytes)) return "image/webp";
  return sniffIsoBmffImageMimeType(bytes);
}

export function readImageDimensions(bytes: Uint8Array): ImageDimensions | null {
  let dimensions: ImageDimensions | null = null;
  if (startsWith(bytes, PNG_SIGNATURE)) {
    dimensions = readPngDimensions(bytes);
  } else if (startsWith(bytes, [0xff, 0xd8])) {
    dimensions = readJpegDimensions(bytes);
  } else if (isWebp(bytes)) {
    dimensions = readWebpDimensions(bytes);
  } else if (startsWith(bytes, GIF_SIGNATURE)) {
    dimensions = readGifDimensions(bytes);
  } else if (startsWith(bytes, [0x42, 0x4d])) {
    dimensions = readBmpDimensions(bytes);
  }
  if (!dimensions || dimensions.width <= 0 || dimensions.height <= 0) {
    return null;
  }
  return dimensions;
}
