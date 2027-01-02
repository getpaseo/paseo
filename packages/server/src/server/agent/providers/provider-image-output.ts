import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import path from "node:path";
import type { Logger } from "pino";
import type { ToolCallImage } from "@getpaseo/protocol/agent-types";
import { parseLocalImagePath } from "@getpaseo/protocol/path-utils";
import {
  isSafeToolCallImageSource,
  normalizeRasterImageMimeType,
  parseBase64DataUri,
  resolveRasterImageFormat,
} from "@getpaseo/protocol/raster-image";
import { createProviderImageMessageId } from "@getpaseo/protocol/timeline-turn";

import {
  PROVIDER_IMAGE_FILE_NAME,
  PROVIDER_IMAGES_DIRECTORY,
  providerImageFileName,
  providerImagesRoot,
} from "../../attachment-files.js";
import { resolvePaseoHome } from "../../paseo-home.js";
import type { AgentTimelineItem } from "../agent-sdk-types.js";

export interface ProviderImageOutput {
  path?: string | null;
  url?: string | null;
  data?: string | null;
  bytes?: Uint8Array | null;
  mimeType?: string | null;
  altText?: string | null;
}

export interface MaterializeToolCallImagesOptions {
  fallbackFilePath?: string | null;
  logger?: Pick<Logger, "warn">;
  callId?: string | null;
  materialize?: typeof materializeProviderImage;
  materializeBytes?: typeof materializeProviderImageBytes;
}

export interface MaterializedProviderImage {
  path: string;
  mimeType: string;
}

const PRIVATE_ATTACHMENT_DIR_MODE = 0o700;
const MATERIALIZED_IMAGE_FILE_MODE = 0o600;
const HASH_CHUNK_BYTES = 1024 * 1024;

let attachmentDirectory: Promise<string> | undefined;
const pendingWrites = new Map<string, Promise<MaterializedProviderImage>>();

function getMaterializedImageAttachmentDir(): Promise<string> {
  attachmentDirectory ??= createAttachmentDirectory().catch((error) => {
    attachmentDirectory = undefined;
    throw error;
  });
  return attachmentDirectory;
}

async function createAttachmentDirectory(): Promise<string> {
  const dir = providerImagesRoot(resolvePaseoHome());
  await fs.mkdir(dir, { recursive: true, mode: PRIVATE_ATTACHMENT_DIR_MODE });
  return dir;
}

function isMissingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

// 128 MiB admits the measured 64 MiB fixture with headroom while bounding disk
// and decoding per image. This is materialization admission, not a wire schema limit.
export const MAX_PROVIDER_IMAGE_BYTES = 128 * 1024 * 1024;
const BASE64_CHUNK_CHARACTERS = 1024 * 1024; // Multiple of four; decode units stay aligned.
const DECODE_SLICE_MS = 10;
let decodeBudgetMs = DECODE_SLICE_MS;
let pendingDecodeYield: Promise<void> | undefined;

async function refillDecodeBudget(): Promise<void> {
  await setImmediate();
  decodeBudgetMs = DECODE_SLICE_MS;
  pendingDecodeYield = undefined;
}

function chargeCpuSlice(startedAt: number): void {
  decodeBudgetMs -= performance.now() - startedAt;
  if (decodeBudgetMs <= 0) {
    pendingDecodeYield = refillDecodeBudget();
  }
}

async function hashImageBytes(bytes: Uint8Array): Promise<string> {
  const hash = createHash("sha256");
  for (let offset = 0; offset < bytes.byteLength; offset += HASH_CHUNK_BYTES) {
    // Check inline so concurrent callers re-check `pendingDecodeYield` without an extra microtask hop.
    let pause = pendingDecodeYield;
    while (pause) {
      await pause;
      pause = pendingDecodeYield;
    }
    const startedAt = performance.now();
    const end = Math.min(bytes.byteLength, offset + HASH_CHUNK_BYTES);
    hash.update(bytes.subarray(offset, end));
    chargeCpuSlice(startedAt);
  }
  return hash.digest("hex");
}

async function materializeHashedImage(input: {
  digest: string;
  mimeType: string;
  extension: string;
  writeContent: (file: fs.FileHandle) => Promise<void>;
}): Promise<MaterializedProviderImage> {
  const filename = providerImageFileName(input.digest, input.extension);
  const directory = getMaterializedImageAttachmentDir();
  const dir = await directory;
  try {
    return await materializeInDirectory(dir, filename, input.mimeType, input.writeContent);
  } catch (error) {
    if (!isMissingPath(error)) throw error;
    // Other requests may have already replaced the directory after the same deletion.
    if (attachmentDirectory === directory) attachmentDirectory = undefined;
    const replacement = await getMaterializedImageAttachmentDir();
    return materializeInDirectory(replacement, filename, input.mimeType, input.writeContent);
  }
}

export async function materializeProviderImageBytes(input: {
  bytes: Uint8Array;
  mimeType: string;
}): Promise<MaterializedProviderImage> {
  const format = resolveRasterImageFormat(input.mimeType);
  if (!format) {
    throw new Error(`Unsupported image MIME type: ${input.mimeType}`);
  }
  if (input.bytes.byteLength === 0) {
    throw new Error("Image attachment is empty");
  }
  if (input.bytes.byteLength > MAX_PROVIDER_IMAGE_BYTES) {
    throw new Error(`Image attachment exceeds ${MAX_PROVIDER_IMAGE_BYTES} bytes`);
  }

  const digest = await hashImageBytes(input.bytes);
  return materializeHashedImage({
    digest,
    mimeType: format.mimeType,
    extension: format.extension,
    writeContent: (file) => file.writeFile(input.bytes),
  });
}

export async function materializeProviderImage(image: {
  data: string;
  mimeType: string | null;
}): Promise<MaterializedProviderImage> {
  const maxEncodedCharacters = Math.ceil(MAX_PROVIDER_IMAGE_BYTES / 3) * 4;
  // Check length before inspecting/copying the payload, including a bounded data URI header.
  if (image.data.length > maxEncodedCharacters + 256) {
    throw new Error(`Image attachment exceeds ${MAX_PROVIDER_IMAGE_BYTES} bytes`);
  }
  const parsed = parseBase64DataUri(image.data);
  const data = parsed.data;
  const mimeType = parsed.mimeType ?? image.mimeType ?? "image/png";
  if (data.length > maxEncodedCharacters) {
    throw new Error(`Image attachment exceeds ${MAX_PROVIDER_IMAGE_BYTES} bytes`);
  }
  const format = resolveRasterImageFormat(mimeType);
  if (!format) {
    throw new Error(`Unsupported image MIME type: ${mimeType}`);
  }
  const hash = createHash("sha256");
  let decodedBytes = 0;
  for await (const chunk of decodeImage(data)) {
    decodedBytes += chunk.byteLength;
    hash.update(chunk);
  }
  if (decodedBytes === 0) {
    throw new Error("Image attachment is empty");
  }
  return materializeHashedImage({
    digest: hash.digest("hex"),
    mimeType: format.mimeType,
    extension: format.extension,
    writeContent: async (file) => {
      // Decode again only for new content, retaining one chunk at a time.
      for await (const chunk of decodeImage(data)) {
        await file.writeFile(chunk);
      }
    },
  });
}

function materializeInDirectory(
  dir: string,
  filename: string,
  mimeType: string,
  writeContent: (file: fs.FileHandle) => Promise<void>,
): Promise<MaterializedProviderImage> {
  const filePath = path.join(dir, filename);
  const pending = pendingWrites.get(filePath);
  if (pending) return pending;

  const write = publishImage(dir, filePath, mimeType, writeContent).finally(() => {
    pendingWrites.delete(filePath);
  });
  pendingWrites.set(filePath, write);
  return write;
}

async function publishImage(
  dir: string,
  filePath: string,
  mimeType: string,
  writeContent: (file: fs.FileHandle) => Promise<void>,
): Promise<MaterializedProviderImage> {
  const [directory, existing] = await Promise.allSettled([fs.lstat(dir), fs.stat(filePath)]);
  if (directory.status === "rejected") throw directory.reason;
  const stats = directory.value;
  const uid = process.platform === "win32" ? undefined : process.getuid?.();
  if (
    !stats.isDirectory() ||
    (uid !== undefined && (stats.uid !== uid || (stats.mode & 0o077) !== 0))
  ) {
    throw Object.assign(new Error("Private image attachment directory is unavailable"), {
      code: "ENOENT",
    });
  }
  if (existing.status === "fulfilled") return { path: filePath, mimeType };
  if (!isMissingPath(existing.reason)) throw existing.reason;

  const stagingPath = path.join(dir, `.pending-${randomUUID()}`);
  const file = await fs.open(stagingPath, "wx", MATERIALIZED_IMAGE_FILE_MODE);
  try {
    try {
      // Restore owner permissions if the umask masked them at open.
      await file.chmod(MATERIALIZED_IMAGE_FILE_MODE);
      await writeContent(file);
    } finally {
      await file.close();
    }
    await fs.rename(stagingPath, filePath);
    return { path: filePath, mimeType };
  } catch (error) {
    await fs.unlink(stagingPath).catch((cleanupError) => {
      if (!isMissingPath(cleanupError)) throw cleanupError;
    });
    throw error;
  }
}

async function* decodeImage(data: string): AsyncGenerator<Buffer> {
  let carry = "";
  let decodedBytes = 0;
  for (let offset = 0; offset < data.length; offset += BASE64_CHUNK_CHARACTERS) {
    // Check inline so concurrent decoders see an updated `pendingDecodeYield` immediately on wakeup.
    let pause = pendingDecodeYield;
    while (pause) {
      await pause;
      pause = pendingDecodeYield;
    }
    // Charge synchronous work across decoders. File I/O and idle time leave the budget intact.
    const startedAt = performance.now();
    // Buffer.from ignores non-base64 characters. Carry incomplete quartets so
    // line-wrapped payloads decode identically across chunk boundaries.
    const chunk =
      carry +
      data.slice(offset, offset + BASE64_CHUNK_CHARACTERS).replace(/[^A-Za-z0-9+/_=-]/g, "");
    const finalChunk = offset + BASE64_CHUNK_CHARACTERS >= data.length || chunk.includes("=");
    const end = finalChunk ? chunk.length : chunk.length - (chunk.length % 4);
    const bytes = Buffer.from(chunk.slice(0, end), "base64");
    chargeCpuSlice(startedAt);
    carry = chunk.slice(end);
    decodedBytes += bytes.length;
    if (decodedBytes > MAX_PROVIDER_IMAGE_BYTES)
      throw new Error("Image attachment exceeds size limit");
    yield bytes;
    if (finalChunk) break;
  }
}

/**
 * Filters a tool call's image references synchronously, keeping only safe local paths, `file:`
 * URIs, and `https://` URLs with non-SVG sources and (when provided) supported raster MIME types.
 * Preserves an explicit empty array (`[]`) so updates can clear previously attached images.
 */
export function sanitizeToolCallImages(
  images: readonly ToolCallImage[] | undefined,
): ToolCallImage[] | undefined {
  if (images === undefined) {
    return undefined;
  }
  if (images.length === 0) {
    return [];
  }
  const kept: ToolCallImage[] = [];
  for (const image of images) {
    const source = image.source.trim();
    if (!isSafeToolCallImageSource(source)) {
      continue;
    }
    let normalizedMimeType: string | undefined;
    if (image.mimeType !== undefined) {
      const normalized = normalizeRasterImageMimeType(image.mimeType);
      if (!normalized) {
        continue;
      }
      normalizedMimeType = normalized;
    }
    kept.push({
      source,
      ...(normalizedMimeType !== undefined ? { mimeType: normalizedMimeType } : {}),
      ...(image.alt !== undefined ? { alt: image.alt } : {}),
    });
  }
  return kept.length > 0 ? kept : undefined;
}

interface PushToolCallImageCandidateInput {
  candidates: ToolCallImage[];
  source: string | null | undefined;
  mimeType: string | null | undefined;
  alt: string | undefined;
}

function pushSafeToolCallImageCandidate({
  candidates,
  source,
  mimeType,
  alt,
}: PushToolCallImageCandidateInput): boolean {
  const trimmed = nonEmptyString(source);
  if (!trimmed || !isSafeToolCallImageSource(trimmed)) {
    return false;
  }
  const normalizedMimeType = nonEmptyString(mimeType) ?? undefined;
  candidates.push({
    source: trimmed,
    ...(normalizedMimeType !== undefined ? { mimeType: normalizedMimeType } : {}),
    ...(alt !== undefined ? { alt } : {}),
  });
  return true;
}

interface ResolveInlineImageDataInput {
  image: ProviderImageOutput;
  rawPath: string | null;
  rawUrl: string | null;
}

function resolveInlineImageData({
  image,
  rawPath,
  rawUrl,
}: ResolveInlineImageDataInput): string | null {
  if (typeof image.data === "string") {
    return image.data;
  }
  if (rawUrl && isDataImageSource(rawUrl)) {
    return rawUrl;
  }
  if (rawPath && isDataImageSource(rawPath)) {
    return rawPath;
  }
  return null;
}

interface ResolvedMaterializeToolCallImagesContext extends Omit<
  MaterializeToolCallImagesOptions,
  "materialize" | "materializeBytes"
> {
  materialize: typeof materializeProviderImage;
  materializeBytes: typeof materializeProviderImageBytes;
}

async function materializeSingleToolCallImage(
  image: ProviderImageOutput,
  candidates: ToolCallImage[],
  context: ResolvedMaterializeToolCallImagesContext,
): Promise<void> {
  const alt = nonEmptyString(image.altText) ?? undefined;
  const explicitMimeType = nonEmptyString(image.mimeType);
  const rawPath = nonEmptyString(image.path);
  const rawUrl = nonEmptyString(image.url);
  const inlineBytes = image.bytes ?? null;
  const inlineData = resolveInlineImageData({ image, rawPath, rawUrl });

  if (inlineBytes === null && inlineData === null) {
    if (
      !pushSafeToolCallImageCandidate({
        candidates,
        source: rawPath,
        mimeType: explicitMimeType,
        alt,
      })
    ) {
      pushSafeToolCallImageCandidate({
        candidates,
        source: rawUrl,
        mimeType: explicitMimeType,
        alt,
      });
    }
    return;
  }

  let dataUriMimeType: string | null = null;
  if (inlineData !== null) {
    dataUriMimeType = nonEmptyString(parseBase64DataUri(inlineData).mimeType);
  }
  const fallbackMimeType = dataUriMimeType ?? explicitMimeType;
  try {
    let saved: MaterializedProviderImage;
    if (inlineBytes !== null) {
      saved = await context.materializeBytes({
        bytes: inlineBytes,
        mimeType: explicitMimeType ?? "",
      });
    } else {
      saved = await context.materialize({ data: inlineData!, mimeType: explicitMimeType });
    }
    candidates.push({
      source: saved.path,
      mimeType: saved.mimeType,
      ...(alt !== undefined ? { alt } : {}),
    });
  } catch (error) {
    context.logger?.warn(
      {
        err: error,
        ...(context.callId ? { callId: context.callId } : {}),
      },
      "tool_call_image_materialize_failed",
    );
    if (
      pushSafeToolCallImageCandidate({
        candidates,
        source: rawPath,
        mimeType: fallbackMimeType,
        alt,
      })
    ) {
      return;
    }
    if (
      pushSafeToolCallImageCandidate({
        candidates,
        source: context.fallbackFilePath,
        mimeType: fallbackMimeType,
        alt,
      })
    ) {
      return;
    }
    pushSafeToolCallImageCandidate({ candidates, source: rawUrl, mimeType: fallbackMimeType, alt });
  }
}

/**
 * Resolves built-in provider image outputs into sanitized `ToolCallImage` references.
 * Prefers supplied inline bytes/base64 over volatile paths, logging a warning and falling
 * back to `image.path` or `fallbackFilePath` if materialization fails.
 */
export async function materializeToolCallImages(
  rawImages: readonly ProviderImageOutput[],
  options: MaterializeToolCallImagesOptions = {},
): Promise<ToolCallImage[] | undefined> {
  if (rawImages.length === 0) {
    return undefined;
  }

  const context: ResolvedMaterializeToolCallImagesContext = {
    fallbackFilePath: options.fallbackFilePath,
    logger: options.logger,
    callId: options.callId,
    materialize: options.materialize ?? materializeProviderImage,
    materializeBytes: options.materializeBytes ?? materializeProviderImageBytes,
  };
  const candidates: ToolCallImage[] = [];

  for (const image of rawImages) {
    await materializeSingleToolCallImage(image, candidates, context);
  }

  return candidates.length > 0 ? sanitizeToolCallImages(candidates) : undefined;
}

// Recognizes markdown rendered for a materialized provider image: its source is a content-hashed
// file in the attachments dir. Matching the full <hash>.<ext> shape (not just a leading "![")
// keeps user-authored text from being mistaken for a provider image during history replay. The
// separator still accepts old doubled-backslash Windows history; new Windows output uses file URIs.
const PROVIDER_IMAGE_MARKDOWN = new RegExp(
  `^!\\[[^\\]]*\\]\\([^)]*${PROVIDER_IMAGES_DIRECTORY}(?:-[^/\\\\)]+)?[/\\\\]+(?:[^/\\\\)]+[/\\\\]+)?${PROVIDER_IMAGE_FILE_NAME}\\)`,
);

export function isProviderImageMarkdown(text: string): boolean {
  return PROVIDER_IMAGE_MARKDOWN.test(text.trimStart());
}

interface RenderProviderImageOutputOptions {
  materialize?: (image: {
    data: string;
    mimeType: string | null;
  }) => Promise<Pick<MaterializedProviderImage, "path">>;
  toolCallId?: string | null;
  imageIndex?: number;
  messageId?: string | null;
}

export { createProviderImageMessageId };

function nonEmptyString(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function isDataImageSource(source: string): boolean {
  return source.trim().toLowerCase().startsWith("data:image/");
}

function escapeMarkdownImageAlt(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\]/g, "\\]");
}

function encodeFilePath(value: string): string {
  return value
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

const OMITTED_PROVIDER_IMAGE_MESSAGE =
  "Image output was omitted because it was not available as a file path or URL.";

function markdownImageSource(value: string): string | null {
  if (/^(https?:|blob:)/i.test(value)) {
    return value;
  }

  const parsed = parseLocalImagePath(value);
  if (!parsed) {
    return null;
  }

  switch (parsed.kind) {
    case "drive": {
      const drive = parsed.path.slice(0, 2);
      return `file:///${drive}${encodeFilePath(parsed.path.slice(2))}`;
    }
    case "unc": {
      const suffix = parsed.segments.length
        ? `/${parsed.segments.map((segment) => encodeURIComponent(segment)).join("/")}`
        : "";
      return `file://${encodeURIComponent(parsed.host)}/${encodeURIComponent(parsed.share)}${suffix}`;
    }
    case "posix":
      return `file://${encodeFilePath(parsed.path)}`;
    case "relative":
      return parsed.path;
  }
}

function escapeMarkdownImageSource(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\)/g, "\\)");
}

export async function renderProviderImageOutputAsAssistantMarkdown(
  image: ProviderImageOutput,
  options: RenderProviderImageOutputOptions = {},
): Promise<AgentTimelineItem | null> {
  const messageId =
    nonEmptyString(options.messageId) ??
    createProviderImageMessageId(options.toolCallId, options.imageIndex);
  const assistantMessage = (text: string): AgentTimelineItem => ({
    type: "assistant_message",
    text,
    ...(messageId ? { messageId } : {}),
  });
  const source = nonEmptyString(image.path) ?? nonEmptyString(image.url);
  if (source && !isDataImageSource(source)) {
    const resolvedSource = markdownImageSource(source);
    if (resolvedSource) {
      const altText = escapeMarkdownImageAlt(nonEmptyString(image.altText) ?? "Image");
      // Image outputs remain standalone paragraphs when adjacent assistant chunks merge.
      return assistantMessage(
        `\n\n![${altText}](${escapeMarkdownImageSource(resolvedSource)})\n\n`,
      );
    }
  }

  const data = nonEmptyString(image.data) ?? (source && isDataImageSource(source) ? source : null);
  if (!data) {
    return source ? assistantMessage(OMITTED_PROVIDER_IMAGE_MESSAGE) : null;
  }

  let materialized: Pick<MaterializedProviderImage, "path"> | null = null;
  try {
    materialized = options.materialize
      ? await options.materialize({
          data,
          mimeType: nonEmptyString(image.mimeType),
        })
      : null;
  } catch {
    materialized = null;
  }
  const materializedSource = materialized?.path ? markdownImageSource(materialized.path) : null;
  if (!materializedSource || isDataImageSource(materialized!.path)) {
    return assistantMessage(OMITTED_PROVIDER_IMAGE_MESSAGE);
  }

  const altText = escapeMarkdownImageAlt(nonEmptyString(image.altText) ?? "Image");
  return assistantMessage(
    `\n\n![${altText}](${escapeMarkdownImageSource(materializedSource)})\n\n`,
  );
}
