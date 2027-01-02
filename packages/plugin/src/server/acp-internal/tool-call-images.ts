import { createHash } from "node:crypto";
import type { ToolCallImage } from "@getpaseo/protocol/agent-types";
import {
  getRasterImageMimeTypeFromPath,
  normalizeRasterImageMimeType,
  parseBase64DataUri,
} from "@getpaseo/protocol/raster-image";
import type { PluginAttachments } from "../attachments.js";

export interface ExtractedAcpImage {
  readonly base64: string;
  readonly mimeType: string;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeBase64Bytes(base64: string): Uint8Array | null {
  if (!base64) {
    return null;
  }
  const decoded = Buffer.from(base64, "base64");
  if (decoded.byteLength === 0) {
    return null;
  }
  return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function extractImageContentBlock(block: Record<string, unknown>): ExtractedAcpImage | null {
  const rawData = nonEmptyString(block.data);
  if (!rawData) {
    return null;
  }
  const parsed = parseBase64DataUri(rawData);
  const suppliedMime = nonEmptyString(block.mimeType) ?? parsed.mimeType;
  const mimeType = normalizeRasterImageMimeType(suppliedMime);
  if (!mimeType || !parsed.data) {
    return null;
  }
  return { base64: parsed.data, mimeType };
}

function resolveBlobResourceMimeType(
  resource: Record<string, unknown>,
  parsedMimeType: string | undefined,
): string | null {
  const explicitMime = nonEmptyString(resource.mimeType) ?? parsedMimeType;
  if (explicitMime !== undefined) {
    return normalizeRasterImageMimeType(explicitMime);
  }
  return typeof resource.uri === "string" ? getRasterImageMimeTypeFromPath(resource.uri) : null;
}

function extractBlobResourceBlock(block: Record<string, unknown>): ExtractedAcpImage | null {
  if (!isObjectRecord(block.resource)) {
    return null;
  }
  const rawBlob = nonEmptyString(block.resource.blob);
  if (!rawBlob) {
    return null;
  }
  const parsed = parseBase64DataUri(rawBlob);
  const mimeType = resolveBlobResourceMimeType(block.resource, parsed.mimeType);
  if (!mimeType || !parsed.data) {
    return null;
  }
  return { base64: parsed.data, mimeType };
}

/** Returns true for ACP image blocks and raster blob resources that should be omitted from text output. */
export function isAcpToolImageContentBlock(block: unknown): boolean {
  if (!isObjectRecord(block)) {
    return false;
  }
  if (block.type === "image") {
    return true;
  }
  if (block.type === "resource") {
    return extractBlobResourceBlock(block) !== null;
  }
  return false;
}

/**
 * Extracts inline raster images from ACP `tool_call` / `tool_call_update` `content` blocks,
 * supporting both `ContentBlock::Image` and raster `ContentBlock::Resource(BlobResourceContents)`.
 */
export function extractAcpToolCallImages(content: unknown): ExtractedAcpImage[] {
  if (!Array.isArray(content)) {
    return [];
  }
  const extracted: ExtractedAcpImage[] = [];
  for (const item of content) {
    if (!isObjectRecord(item) || item.type !== "content" || !isObjectRecord(item.content)) {
      continue;
    }
    const block = item.content;
    let image: ExtractedAcpImage | null = null;
    if (block.type === "image") {
      image = extractImageContentBlock(block);
    } else if (block.type === "resource") {
      image = extractBlobResourceBlock(block);
    }
    if (image) {
      extracted.push(image);
    }
  }
  return extracted;
}

/** Deterministic digest over extracted inline image payloads for update deduplication. */
export function digestExtractedAcpImages(images: readonly ExtractedAcpImage[]): string | null {
  if (images.length === 0) {
    return null;
  }
  const hash = createHash("sha256");
  for (const image of images) {
    hash.update(image.mimeType);
    hash.update("\0");
    hash.update(image.base64);
    hash.update("\0");
  }
  return hash.digest("hex");
}

/**
 * Decodes and saves extracted ACP inline images through the host-owned binary attachment store.
 * Individual save failures are logged and skipped so the tool call itself still completes.
 */
export async function saveExtractedAcpImages(
  images: readonly ExtractedAcpImage[],
  attachments: PluginAttachments,
  onError: (error: unknown) => void,
): Promise<ToolCallImage[] | undefined> {
  const savedImages: ToolCallImage[] = [];
  for (const image of images) {
    const bytes = decodeBase64Bytes(image.base64);
    if (!bytes) {
      continue;
    }
    try {
      const saved = await attachments.saveImage({
        data: bytes,
        mimeType: image.mimeType,
      });
      savedImages.push({
        source: saved.path,
        mimeType: saved.mimeType,
      });
    } catch (error) {
      onError(error);
    }
  }
  return savedImages.length > 0 ? savedImages : undefined;
}
