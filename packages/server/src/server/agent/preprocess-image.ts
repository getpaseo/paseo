import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { PhotonImage } from "@silvia-odwyer/photon-node";
import type { Logger } from "pino";
import { applyExifOrientation } from "./exif-orientation.js";
import {
  isAnimatedContainer,
  readImageDimensions,
  sniffRasterMimeType,
  type ImageDimensions,
} from "./image-dimensions.js";

type Photon = typeof import("@silvia-odwyer/photon-node");

export const MAX_IMAGE_DIMENSION = 2000;
// Base64 length budget under the 5 MB provider ceiling.
export const MAX_IMAGE_BYTES = 4.5 * 1024 * 1024;
// Caps RGBA decode memory (~200 MB) before handing bytes to WASM.
export const MAX_SOURCE_PIXELS = 50_000_000;
export const MAX_SOURCE_BYTES = 64 * 1024 * 1024;
export const MAX_IMAGES_PER_PROMPT = 100;

const JPEG_QUALITIES = [80, 70, 55, 40];
const JPEG_EOI = Buffer.from([0xff, 0xd9]);
const SCALE_STEP = 0.75;
const MIN_DIMENSION = 320;
const PASSTHROUGH_MIME_TYPES = new Set(["image/gif", "image/svg+xml"]);

export interface ImageAttachment {
  data: string;
  mimeType: string;
}

export interface ImageLimits {
  maxDimension?: number;
  maxBytes?: number;
}

export interface ImageTooLargeErrorOptions {
  reason: string;
  mimeType: string;
  encodedBytes: number;
  dimensions: ImageDimensions | null;
}

export class ImageTooLargeError extends Error {
  readonly mimeType: string;
  readonly encodedBytes: number;
  readonly width: number | null;
  readonly height: number | null;

  constructor(options: ImageTooLargeErrorOptions) {
    super(`Image attachment rejected: ${options.reason}`);
    this.name = "ImageTooLargeError";
    this.mimeType = options.mimeType;
    this.encodedBytes = options.encodedBytes;
    this.width = options.dimensions?.width ?? null;
    this.height = options.dimensions?.height ?? null;
  }
}

export interface ImageDecodeErrorOptions {
  mimeType: string;
  dimensions: ImageDimensions;
  cause: unknown;
}

export class ImageDecodeError extends Error {
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;

  constructor(options: ImageDecodeErrorOptions) {
    super(
      `Could not process a ${options.dimensions.width}x${options.dimensions.height} ${options.mimeType} attachment that is over the provider's limits`,
      { cause: options.cause },
    );
    this.name = "ImageDecodeError";
    this.mimeType = options.mimeType;
    this.width = options.dimensions.width;
    this.height = options.dimensions.height;
  }
}

export interface TooManyImagesErrorOptions {
  count: number;
  limit: number;
}

export class TooManyImagesError extends Error {
  readonly count: number;
  readonly limit: number;

  constructor(options: TooManyImagesErrorOptions) {
    super(`Prompt carries ${options.count} images, more than the limit of ${options.limit}`);
    this.name = "TooManyImagesError";
    this.count = options.count;
    this.limit = options.limit;
  }
}

function normalizeMimeTypeLabel(mimeType: string): string {
  return mimeType.split(";")[0]!.trim().toLowerCase();
}

function isPassthrough(mimeType: string, bytes: Uint8Array): boolean {
  return PASSTHROUGH_MIME_TYPES.has(normalizeMimeTypeLabel(mimeType)) || isAnimatedContainer(bytes);
}

function withCorrectedMimeType(
  image: ImageAttachment,
  sniffedMimeType: string | null,
): ImageAttachment {
  if (!sniffedMimeType || normalizeMimeTypeLabel(image.mimeType) === sniffedMimeType) {
    return image;
  }
  return { data: image.data, mimeType: sniffedMimeType };
}

let photonLoad: Promise<Photon> | undefined;

// Pure-WASM codec (Electron builds with npmRebuild: false); lazy-loaded on first resize.
function loadPhoton(): Promise<Photon> {
  photonLoad ??= import("@silvia-odwyer/photon-node").then(
    (mod) => (mod as { default?: Photon }).default ?? mod,
  );
  return photonLoad;
}

function base64Length(byteLength: number): number {
  return Math.ceil(byteLength / 3) * 4;
}

interface Encoded {
  bytes: Uint8Array;
  mimeType: string;
}

interface Clamped extends Encoded {
  width: number;
  height: number;
}

type EncodeAttempt = { fits: true; encoded: Encoded } | { fits: false; smallest: Encoded };

function encodeWithinBudget(image: PhotonImage, maxBytes: number): EncodeAttempt {
  const png = image.get_bytes();
  if (base64Length(png.byteLength) <= maxBytes) {
    return { fits: true, encoded: { bytes: png, mimeType: "image/png" } };
  }
  let jpeg: Uint8Array | undefined;
  for (const quality of JPEG_QUALITIES) {
    jpeg = image.get_bytes_jpeg(quality);
    if (base64Length(jpeg.byteLength) <= maxBytes) {
      return { fits: true, encoded: { bytes: jpeg, mimeType: "image/jpeg" } };
    }
  }
  return { fits: false, smallest: { bytes: jpeg!, mimeType: "image/jpeg" } };
}

function fitWithin(width: number, height: number, max: number): [number, number] {
  if (width <= max && height <= max) {
    return [width, height];
  }
  const scale = max / Math.max(width, height);
  return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))];
}

function clampToBudget(options: {
  photon: Photon;
  decoded: PhotonImage;
  target: [number, number];
  maxBytes: number;
  logger?: Logger;
}): Clamped {
  const { photon, decoded, maxBytes, logger } = options;
  let [targetWidth, targetHeight] = options.target;
  let smallest: Clamped | undefined;
  let source = decoded;
  try {
    for (;;) {
      const scaled =
        source.get_width() === targetWidth && source.get_height() === targetHeight
          ? source
          : photon.resize(source, targetWidth, targetHeight, photon.SamplingFilter.Lanczos3);
      if (source !== decoded && source !== scaled) {
        source.free();
      }
      source = scaled;
      const width = scaled.get_width();
      const height = scaled.get_height();
      const attempt = encodeWithinBudget(scaled, maxBytes);
      if (attempt.fits) {
        return { ...attempt.encoded, width, height };
      }
      if (!smallest || attempt.smallest.bytes.byteLength < smallest.bytes.byteLength) {
        smallest = { ...attempt.smallest, width, height };
      }
      const nextWidth = Math.floor(targetWidth * SCALE_STEP);
      const nextHeight = Math.floor(targetHeight * SCALE_STEP);
      if (Math.min(nextWidth, nextHeight) < MIN_DIMENSION) {
        break;
      }
      targetWidth = nextWidth;
      targetHeight = nextHeight;
    }
  } finally {
    if (source !== decoded) {
      source.free();
    }
  }
  const result = smallest!;
  logger?.warn(
    { bytes: result.bytes.byteLength, maxBytes },
    "Image stays over the byte budget at the minimum size, sending it anyway",
  );
  return result;
}

function decodePhotonImage(photon: Photon, input: Buffer, mimeType: string): PhotonImage {
  try {
    return photon.PhotonImage.new_from_byteslice(input);
  } catch (error) {
    // Some Android encoders omit the trailing JPEG EOI marker (0xFF 0xD9), which causes
    // photon_rs to panic on decode even when the scan data is complete.
    if (
      normalizeMimeTypeLabel(mimeType) === "image/jpeg" &&
      (input.length < 2 || input[input.length - 2] !== 0xff || input[input.length - 1] !== 0xd9)
    ) {
      return photon.PhotonImage.new_from_byteslice(Buffer.concat([input, JPEG_EOI]));
    }
    throw error;
  }
}

function decodeAndClamp(options: {
  photon: Photon;
  input: Buffer;
  dimensions: ImageDimensions;
  mimeType: string;
  maxDimension: number;
  maxBytes: number;
  logger?: Logger;
}): Clamped {
  const { photon, input } = options;
  let decoded: PhotonImage | undefined;
  try {
    const raw = decodePhotonImage(photon, input, options.mimeType);
    decoded = applyExifOrientation({ photon, image: raw, originalBytes: input });
    if (decoded !== raw) {
      raw.free();
    }
    return clampToBudget({
      photon,
      decoded,
      target: fitWithin(decoded.get_width(), decoded.get_height(), options.maxDimension),
      maxBytes: options.maxBytes,
      logger: options.logger,
    });
  } catch (error) {
    throw new ImageDecodeError({
      mimeType: options.mimeType,
      dimensions: options.dimensions,
      cause: error,
    });
  } finally {
    decoded?.free();
  }
}

function assertPassthroughWithinLimits(params: {
  dimensions: ImageDimensions | null;
  encodedBytes: number;
  mimeType: string;
  maxDimension: number;
  overBudget: boolean;
}): void {
  const { dimensions, encodedBytes, mimeType, maxDimension, overBudget } = params;
  const oversizedFrame =
    dimensions !== null && (dimensions.width > maxDimension || dimensions.height > maxDimension);
  if (!oversizedFrame && !overBudget) {
    return;
  }
  throw new ImageTooLargeError({
    reason:
      dimensions && oversizedFrame
        ? `it is ${dimensions.width}x${dimensions.height}, over the ${maxDimension}px limit, and an animated or vector image cannot be resized without changing what it is`
        : `its encoded payload is ${encodedBytes} bytes, over the provider's byte budget, and an animated or vector image cannot be re-encoded without changing what it is`,
    mimeType,
    encodedBytes,
    dimensions,
  });
}

export interface PreprocessImageOptions {
  image: ImageAttachment;
  logger?: Logger;
  limits?: ImageLimits;
}

export async function preprocessImage(options: PreprocessImageOptions): Promise<ImageAttachment> {
  const { image, logger } = options;
  const maxDimension = options.limits?.maxDimension ?? MAX_IMAGE_DIMENSION;
  const maxBytes = options.limits?.maxBytes ?? MAX_IMAGE_BYTES;

  if (image.data.length > MAX_SOURCE_BYTES) {
    throw new ImageTooLargeError({
      reason: `its encoded payload is ${image.data.length} bytes, over the ${MAX_SOURCE_BYTES} byte ceiling`,
      mimeType: image.mimeType,
      encodedBytes: image.data.length,
      dimensions: null,
    });
  }

  const input = Buffer.from(image.data, "base64");
  const sniffedMimeType = sniffRasterMimeType(input);
  const effectiveMimeType = sniffedMimeType ?? image.mimeType;
  const dimensions = readImageDimensions(input);
  const overBudget = image.data.length > maxBytes;

  if (isPassthrough(effectiveMimeType, input)) {
    assertPassthroughWithinLimits({
      dimensions,
      encodedBytes: image.data.length,
      mimeType: effectiveMimeType,
      maxDimension,
      overBudget,
    });
    return withCorrectedMimeType(image, sniffedMimeType);
  }

  if (!dimensions) {
    if (image.data.length <= maxBytes) {
      return withCorrectedMimeType(image, sniffedMimeType);
    }
    throw new ImageTooLargeError({
      reason: `its encoded payload is over the provider's byte budget and its container (${effectiveMimeType}) is not one this daemon can resize`,
      mimeType: effectiveMimeType,
      encodedBytes: image.data.length,
      dimensions: null,
    });
  }

  const { width, height } = dimensions;
  if (width * height > MAX_SOURCE_PIXELS) {
    throw new ImageTooLargeError({
      reason: `it declares ${width}x${height} pixels, over the ${MAX_SOURCE_PIXELS} pixel decode ceiling`,
      mimeType: effectiveMimeType,
      encodedBytes: image.data.length,
      dimensions,
    });
  }

  if (width <= maxDimension && height <= maxDimension && !overBudget) {
    return withCorrectedMimeType(image, sniffedMimeType);
  }

  const photon = await loadPhoton();
  const clamped = decodeAndClamp({
    photon,
    input,
    dimensions,
    mimeType: effectiveMimeType,
    maxDimension,
    maxBytes,
    logger,
  });

  logger?.info(
    {
      fromWidth: width,
      fromHeight: height,
      toWidth: clamped.width,
      toHeight: clamped.height,
      fromBytes: input.byteLength,
      toBytes: clamped.bytes.byteLength,
      toMimeType: clamped.mimeType,
    },
    "Clamped oversized image before dispatching to agent provider",
  );

  return { data: Buffer.from(clamped.bytes).toString("base64"), mimeType: clamped.mimeType };
}

export interface PreprocessImagesOptions {
  images: Array<ImageAttachment> | undefined;
  logger?: Logger;
  limits?: ImageLimits;
}

export async function preprocessImages(
  options: PreprocessImagesOptions,
): Promise<Array<ImageAttachment> | undefined> {
  const { images } = options;
  if (!images || images.length === 0) {
    return images;
  }
  if (images.length > MAX_IMAGES_PER_PROMPT) {
    throw new TooManyImagesError({ count: images.length, limit: MAX_IMAGES_PER_PROMPT });
  }
  const processed: Array<ImageAttachment> = [];
  for (const image of images) {
    if (processed.length > 0) {
      // Yield between synchronous WASM decodes so one prompt does not starve the daemon loop.
      await yieldToEventLoop();
    }
    processed.push(
      await preprocessImage({ image, logger: options.logger, limits: options.limits }),
    );
  }
  return processed;
}
