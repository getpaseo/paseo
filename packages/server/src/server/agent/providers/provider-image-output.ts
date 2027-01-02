import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import path from "node:path";
import type { ProviderToolCallImage } from "@getpaseo/plugin/server/provider";
import { parseLocalImagePath } from "@getpaseo/protocol/path-utils";
import { createProviderImageMessageId } from "@getpaseo/protocol/timeline-turn";

import {
  PROVIDER_IMAGE_FILE_NAME,
  PROVIDER_IMAGES_DIRECTORY,
  providerImageFileName,
  providerImagesRoot,
} from "../../attachment-files.js";
import { resolvePaseoHome } from "../../paseo-home.js";
import {
  getRasterImageExtension,
  hasSvgExtension,
  isSupportedRasterImageMimeType,
  isSvgPath,
  normalizeMimeType,
} from "@getpaseo/protocol/raster-image";
import type { AgentTimelineItem, ToolCallImage } from "../agent-sdk-types.js";

export interface ProviderImageOutput {
  path?: string | null;
  url?: string | null;
  data?: string | null;
  mimeType?: string | null;
  altText?: string | null;
}

export interface MaterializedProviderImage {
  path: string;
}

export interface MaterializeProviderImageInput {
  data: string;
  mimeType: string | null;
}

export type ProviderImageMaterializer = (
  image: MaterializeProviderImageInput,
) => Promise<MaterializedProviderImage>;

const PRIVATE_ATTACHMENT_DIR_MODE = 0o700;
const MATERIALIZED_IMAGE_FILE_MODE = 0o600;

const attachmentDirectories = new Map<string, Promise<string>>();
const pendingWrites = new Map<string, Promise<MaterializedProviderImage>>();

function getMaterializedImageAttachmentDir(paseoHome = resolvePaseoHome()): Promise<string> {
  const existing = attachmentDirectories.get(paseoHome);
  if (existing) return existing;
  const created = createAttachmentDirectory(paseoHome).catch((error) => {
    if (attachmentDirectories.get(paseoHome) === created) {
      attachmentDirectories.delete(paseoHome);
    }
    throw error;
  });
  attachmentDirectories.set(paseoHome, created);
  return created;
}

async function createAttachmentDirectory(paseoHome: string): Promise<string> {
  const dir = providerImagesRoot(paseoHome);
  await fs.mkdir(dir, { recursive: true, mode: PRIVATE_ATTACHMENT_DIR_MODE });
  return dir;
}

function isMissingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function getImageExtension(mimeType: string): string {
  return getRasterImageExtension(mimeType) ?? "bin";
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

const MAX_DATA_URI_HEADER_CHARS = 256;
const DEFAULT_INLINE_IMAGE_MIME_TYPE = "image/png";
const DATA_URI_PREFIX = /^data:/i;
const DATA_URI_BASE64_SUFFIX = /;base64$/i;

interface ParsedInlineImageData {
  data: string;
  mimeType: string;
}

function resolveDefaultInlineMimeType(mimeType: string | null): string {
  return normalizeMimeType(mimeType) ?? DEFAULT_INLINE_IMAGE_MIME_TYPE;
}

/**
 * Single parser for inline base64 payloads and `data:<mime>;base64,<payload>` URIs.
 * Returns `null` when a `data:` URI is malformed (missing or oversized `;base64,` header).
 */
function parseInlineImageData(
  rawData: string,
  fallbackMimeType: string | null,
): ParsedInlineImageData | null {
  if (DATA_URI_PREFIX.test(rawData.slice(0, 5))) {
    // Per WHATWG Fetch / RFC 2397, the first comma terminates the data URI header.
    const headerSlice = rawData.slice(0, MAX_DATA_URI_HEADER_CHARS + 8);
    const commaIndex = headerSlice.indexOf(",");
    if (commaIndex < 0) return null;
    const beforeComma = headerSlice.slice(0, commaIndex);
    if (!DATA_URI_BASE64_SUFFIX.test(beforeComma)) return null;
    const separator = commaIndex - 7;
    if (separator >= MAX_DATA_URI_HEADER_CHARS) {
      return null;
    }
    const headerMime = normalizeMimeType(rawData.slice(5, separator));
    if (!headerMime) return null;
    return {
      mimeType: headerMime,
      data: rawData.slice(commaIndex + 1),
    };
  }
  return {
    mimeType: resolveDefaultInlineMimeType(fallbackMimeType),
    data: rawData,
  };
}

export async function materializeProviderImage(
  image: MaterializeProviderImageInput,
): Promise<MaterializedProviderImage> {
  const maxEncodedCharacters = Math.ceil(MAX_PROVIDER_IMAGE_BYTES / 3) * 4;
  // Check length before inspecting/copying the payload, including a bounded data URI header.
  if (image.data.length > maxEncodedCharacters + MAX_DATA_URI_HEADER_CHARS) {
    throw new Error(`Image attachment exceeds ${MAX_PROVIDER_IMAGE_BYTES} bytes`);
  }
  const parsed = parseInlineImageData(image.data, image.mimeType);
  let data = image.data;
  let mimeType: string;
  if (parsed) {
    data = parsed.data;
    mimeType = parsed.mimeType;
  } else {
    mimeType = resolveDefaultInlineMimeType(image.mimeType);
  }
  if (data.length > maxEncodedCharacters) {
    throw new Error(`Image attachment exceeds ${MAX_PROVIDER_IMAGE_BYTES} bytes`);
  }
  const hash = createHash("sha256");
  for await (const bytes of decodeImage(data)) hash.update(bytes);
  const filename = providerImageFileName(hash.digest("hex"), getImageExtension(mimeType));
  const paseoHome = resolvePaseoHome();
  const directory = getMaterializedImageAttachmentDir(paseoHome);
  const dir = await directory;
  try {
    return await materializeInDirectory(dir, filename, data);
  } catch (error) {
    if (!isMissingPath(error)) throw error;
    // Other requests may have already replaced the directory after the same deletion.
    if (attachmentDirectories.get(paseoHome) === directory) {
      attachmentDirectories.delete(paseoHome);
    }
    const replacement = await getMaterializedImageAttachmentDir(paseoHome);
    return materializeInDirectory(replacement, filename, data);
  }
}

function materializeInDirectory(
  dir: string,
  filename: string,
  data: string,
): Promise<MaterializedProviderImage> {
  const filePath = path.join(dir, filename);
  const pending = pendingWrites.get(filePath);
  if (pending) return pending;

  const write = publishImage(dir, filePath, data).finally(() => {
    pendingWrites.delete(filePath);
  });
  pendingWrites.set(filePath, write);
  return write;
}

async function publishImage(
  dir: string,
  filePath: string,
  data: string,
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
  if (existing.status === "fulfilled") return { path: filePath };
  if (!isMissingPath(existing.reason)) throw existing.reason;

  const stagingPath = path.join(dir, `.pending-${randomUUID()}`);
  const file = await fs.open(stagingPath, "wx", MATERIALIZED_IMAGE_FILE_MODE);
  try {
    try {
      // Restore owner permissions if the umask masked them at open.
      await file.chmod(MATERIALIZED_IMAGE_FILE_MODE);
      // Decode again only for new content, retaining one chunk at a time.
      for await (const bytes of decodeImage(data)) await file.writeFile(bytes);
    } finally {
      await file.close();
    }
    await fs.rename(stagingPath, filePath);
    return { path: filePath };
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
    decodeBudgetMs -= performance.now() - startedAt;
    if (decodeBudgetMs <= 0) pendingDecodeYield = refillDecodeBudget();
    carry = chunk.slice(end);
    decodedBytes += bytes.length;
    if (decodedBytes > MAX_PROVIDER_IMAGE_BYTES)
      throw new Error("Image attachment exceeds size limit");
    yield bytes;
    if (finalChunk) break;
  }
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
  materialize?: ProviderImageMaterializer;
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

  let materialized: MaterializedProviderImage | null = null;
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

export interface MaterializeToolCallImagesOptions {
  materialize?: ProviderImageMaterializer;
  onError?: (error: unknown, image: ProviderToolCallImage) => void;
}

const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:[\\/]/;
const URI_SCHEME_PREFIX = /^[A-Za-z][A-Za-z0-9+.-]*:/;

/**
 * Validates and normalizes a local host file path (or `file://` URI) for `tool_call.images`.
 * Rejects empty values, non-`file:` URI schemes (`http:`, `https:`, `data:`, `blob:`,
 * `javascript:`, etc.), Win32 device paths, malformed `file:` URIs, and `.svg` paths.
 */
export function sanitizeToolCallImagePath(value: string | null | undefined): string | null {
  const trimmed = nonEmptyString(value);
  if (!trimmed) return null;

  if (/^file:/i.test(trimmed)) {
    const parsed = parseLocalImagePath(trimmed);
    if (!parsed) return null;
    const normalized = parsed.kind === "unc" ? parsed.canonical : parsed.path;
    if (hasSvgExtension(normalized)) return null;
    return normalized;
  }

  if (!WINDOWS_DRIVE_PREFIX.test(trimmed) && URI_SCHEME_PREFIX.test(trimmed)) {
    return null;
  }

  if (isSvgPath(trimmed)) return null;
  if (!parseLocalImagePath(trimmed)) return null;
  return trimmed;
}

/**
 * Validates an external URL for `tool_call.images`.
 * Allows only `https://` URLs whose path does not end in `.svg` (rejecting `http://`,
 * `data:`, `blob:`, `javascript:`, `file:`, and malformed URLs).
 */
export function sanitizeToolCallImageUrl(value: string | null | undefined): string | null {
  const trimmed = nonEmptyString(value);
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (hasSvgExtension(parsed.pathname)) return null;
  return trimmed;
}

function resolveNonInlineToolCallImage(
  image: Extract<ProviderToolCallImage, { type: "path" | "url" }>,
): ToolCallImage | null {
  const mimeType = normalizeMimeType(image.mimeType);
  if (mimeType && !isSupportedRasterImageMimeType(mimeType)) return null;
  let source: string | null;
  if (image.type === "path") {
    source = sanitizeToolCallImagePath(image.path);
  } else {
    source = sanitizeToolCallImageUrl(image.url);
  }
  if (!source) return null;
  const alt = nonEmptyString(image.alt);
  return {
    source,
    ...(mimeType ? { mimeType } : {}),
    ...(alt ? { alt } : {}),
  };
}

export type ResolvedToolCallImages =
  | { status: "ready"; images: ToolCallImage[] }
  | { status: "deferred"; resolve: () => Promise<ToolCallImage[]> };

/**
 * Resolves provider-supplied tool-call images (`path`, `url`, `inline`), returning synchronously
 * when no entry requires async materialization and deferring only when disk materialization is needed.
 */
export function resolveToolCallImages(
  images: readonly ProviderToolCallImage[],
  options: MaterializeToolCallImagesOptions = {},
): ResolvedToolCallImages {
  if (images.length === 0) {
    return { status: "ready", images: [] };
  }
  if (images.some((image) => image.type === "inline")) {
    return {
      status: "deferred",
      resolve: () => materializeToolCallImages(images, options),
    };
  }
  const syncResolved: ToolCallImage[] = [];
  for (const image of images) {
    if (image.type === "path" || image.type === "url") {
      const entry = resolveNonInlineToolCallImage(image);
      if (entry) syncResolved.push(entry);
    }
  }
  return { status: "ready", images: syncResolved };
}

function parseInlineToolCallImage(
  rawData: string,
  declaredMimeType: string,
): ParsedInlineImageData | null {
  const declared = normalizeMimeType(declaredMimeType);
  if (!declared || getRasterImageExtension(declared) === null) {
    return null;
  }
  const parsed = parseInlineImageData(rawData, declared);
  if (!parsed) return null;
  const payload = nonEmptyString(parsed.data);
  if (!payload) return null;
  if (getRasterImageExtension(parsed.mimeType) === null) {
    return null;
  }
  return { data: payload, mimeType: parsed.mimeType };
}

/**
 * Shared boundary for turning provider-supplied tool-call images (`path`, `url`, `inline`)
 * into safe wire `ToolCallImage` entries. Materializes inline bytes to content-addressed files
 * under `$PASEO_HOME/paseo-attachments/` and drops invalid, unsafe, unsupported, or SVG entries.
 */
export async function materializeToolCallImages(
  images: readonly ProviderToolCallImage[],
  options: MaterializeToolCallImagesOptions = {},
): Promise<ToolCallImage[]> {
  const materialize = options.materialize ?? materializeProviderImage;
  const resolved: ToolCallImage[] = [];

  for (const image of images) {
    if (image.type === "path" || image.type === "url") {
      const entry = resolveNonInlineToolCallImage(image);
      if (entry) resolved.push(entry);
      continue;
    }

    const rawData = nonEmptyString(image.data);
    if (!rawData) continue;
    const parsed = parseInlineToolCallImage(rawData, image.mimeType);
    if (!parsed) continue;

    try {
      const materialized = await materialize({ data: parsed.data, mimeType: parsed.mimeType });
      const source = sanitizeToolCallImagePath(materialized.path);
      if (!source) continue;
      const alt = nonEmptyString(image.alt);
      resolved.push({
        source,
        mimeType: parsed.mimeType,
        ...(alt ? { alt } : {}),
      });
    } catch (error) {
      options.onError?.(error, image);
    }
  }

  return resolved;
}
