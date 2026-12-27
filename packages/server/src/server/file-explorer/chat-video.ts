import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { MAX_CHAT_VIDEO_BYTES, type ChatVideoRange } from "@getpaseo/protocol/chat-video";

const MP4_BRAND = /^(?:isom|iso[2-9]|mp4[12]|avc1|hvc1|hev1|M4V |M4VH|M4VP|MSNV|dash|qt  )$/;
const WEBM_DOC_TYPE = Buffer.from([0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]);

function videoMime(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case ".mp4":
    case ".m4v":
      return "video/mp4";
    case ".mov":
      return "video/quicktime";
    case ".webm":
      return "video/webm";
    default:
      throw new Error("Unsupported chat video format");
  }
}

export function assertVideoPath(requestedPath: string, resolvedPath: string): void {
  if (videoMime(requestedPath) !== videoMime(resolvedPath)) {
    throw new Error("Video path does not match the target format");
  }
}

export async function inspectChatVideo(
  handle: FileHandle,
  filePath: string,
  totalSize: number,
  revision: string,
  range: ChatVideoRange,
): Promise<string> {
  if (totalSize > MAX_CHAT_VIDEO_BYTES) throw new Error("Chat video exceeds 256 MiB");
  if (range.revision !== undefined && range.revision !== revision) {
    throw new Error("Video changed during transfer");
  }
  if (range.offset >= totalSize)
    throw new RangeError("Video range starts past the end of the file");

  // Classify from the same open descriptor that supplies the transfer, even on a later slice.
  const mimeType = videoMime(filePath);
  const buffer = Buffer.alloc(Math.min(totalSize, 256));
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
  const header = buffer.subarray(0, bytesRead);
  const supported =
    mimeType === "video/webm"
      ? header.length >= 12 &&
        header.readUInt32BE(0) === 0x1a45dfa3 &&
        header.includes(WEBM_DOC_TYPE)
      : header.length >= 16 &&
        header.readUInt32BE(0) >= 16 &&
        header.readUInt32BE(0) <= totalSize &&
        header.toString("latin1", 4, 8) === "ftyp" &&
        MP4_BRAND.test(header.toString("latin1", 8, 12));
  if (!supported) throw new Error("Unsupported chat video content");
  return mimeType;
}
