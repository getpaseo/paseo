import { Buffer } from "buffer";
import type { PickedFile, PickedImage } from "@getpaseo/plugin/client/react-native";
import { getFileExtension, getRasterImageMimeTypeFromPath } from "@/attachments/file-types";

export interface PickedFileSource {
  fileName: string;
  mimeType?: string | null;
  byteLength: number;
  readBytes(offset: number, length: number): Promise<Uint8Array>;
}

export interface PickerAsset {
  uri: string;
  base64?: string | null;
  mimeType?: string | null;
  fileName?: string | null;
  width: number;
  height: number;
}

const DOC_MIME: Readonly<Record<string, string>> = {
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".xml": "application/xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".svg": "image/svg+xml",
  ".heic": "image/heic",
  ".heif": "image/heif",
};

export const inferFileMimeType = (fileName: string): string =>
  getRasterImageMimeTypeFromPath(fileName) ??
  DOC_MIME[getFileExtension(fileName)] ??
  "application/octet-stream";

export function clampByteRange(offset: number, length: number, byteLength: number) {
  if (!Number.isInteger(offset) || offset < 0)
    throw new RangeError(`offset must be a non-negative integer, got ${offset}`);
  if (!Number.isInteger(length) || length < 0)
    throw new RangeError(`length must be a non-negative integer, got ${length}`);
  return { offset, length: Math.max(0, Math.min(byteLength, offset + length) - offset) };
}

export const bytesToBase64 = (bytes: Uint8Array): string =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");

export function base64ByteLength(base64: string): number {
  let padding = 0;
  if (base64.endsWith("==")) padding = 2;
  else if (base64.endsWith("=")) padding = 1;
  return (base64.length * 3) / 4 - padding;
}

export function toPickedFile(source: PickedFileSource): PickedFile {
  const { fileName, byteLength } = source;
  return {
    fileName,
    mimeType: source.mimeType || inferFileMimeType(fileName),
    byteLength,
    async readBase64(offset, length) {
      const range = clampByteRange(offset, length, byteLength);
      return range.length === 0
        ? ""
        : bytesToBase64(await source.readBytes(range.offset, range.length));
    },
  };
}

export function toPickedImage(asset: PickerAsset): PickedImage | null {
  if (!asset.base64) return null;
  return {
    uri: asset.uri,
    base64: asset.base64,
    mimeType: asset.mimeType || inferFileMimeType(asset.fileName || asset.uri),
    ...(asset.fileName ? { fileName: asset.fileName } : {}),
    width: asset.width,
    height: asset.height,
    byteLength: base64ByteLength(asset.base64),
  };
}
