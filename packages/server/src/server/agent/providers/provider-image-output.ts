import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import path from "node:path";
import { parseLocalImagePath } from "@getpaseo/protocol/path-utils";

import {
  PROVIDER_IMAGE_FILE_NAME,
  PROVIDER_IMAGES_DIRECTORY,
  providerImageFileName,
  providerImagesRoot,
} from "../../attachment-files.js";
import { readImageDimensions, sniffRasterMimeType } from "../image-dimensions.js";
import { resolvePaseoHome } from "../../paseo-home.js";
import type { AgentTimelineItem } from "../agent-sdk-types.js";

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

const PRIVATE_ATTACHMENT_DIR_MODE = 0o700;
const MATERIALIZED_IMAGE_FILE_MODE = 0o600;

let attachmentDirectory: Promise<string> | undefined;
const pendingWrites = new Map<string, Promise<MaterializedProviderImage>>();

function getMaterializedImageAttachmentDir(): Promise<string> {
  attachmentDirectory ??= createAttachmentDirectory().catch((error) => {
    attachmentDirectory = undefined;
    throw error;
  });
  return attachmentDirectory;
}

async function createAttachmentDirectory(home = resolvePaseoHome()): Promise<string> {
  const dir = providerImagesRoot(home);
  await fs.mkdir(dir, { recursive: true, mode: PRIVATE_ATTACHMENT_DIR_MODE });
  return dir;
}

function isMissingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function getImageExtension(mimeType: string): string {
  switch (mimeType) {
    case "image/jpeg":
      return "jpg";
    case "image/png":
      return "png";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "image/bmp":
      return "bmp";
    case "image/tiff":
      return "tiff";
    default:
      return "bin";
  }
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

export async function materializeProviderImage(image: {
  data: string;
  mimeType: string | null;
}): Promise<MaterializedProviderImage> {
  const maxEncodedCharacters = Math.ceil(MAX_PROVIDER_IMAGE_BYTES / 3) * 4;
  // Check length before inspecting/copying the payload, including a bounded data URI header.
  if (image.data.length > maxEncodedCharacters + 256) {
    throw new Error(`Image attachment exceeds ${MAX_PROVIDER_IMAGE_BYTES} bytes`);
  }
  let data = image.data;
  let mimeType = image.mimeType ?? "image/png";
  if (data.startsWith("data:")) {
    const separator = data.indexOf(";base64,");
    if (separator >= 0 && separator < 256) {
      mimeType = data.slice(5, separator);
      data = data.slice(separator + 8);
    }
  }
  if (data.length > maxEncodedCharacters) {
    throw new Error(`Image attachment exceeds ${MAX_PROVIDER_IMAGE_BYTES} bytes`);
  }
  const hash = createHash("sha256");
  for await (const bytes of decodeImage(data)) hash.update(bytes);
  const filename = providerImageFileName(hash.digest("hex"), getImageExtension(mimeType));
  const directory = getMaterializedImageAttachmentDir();
  const dir = await directory;
  try {
    return await materializeInDirectory(dir, filename, data);
  } catch (error) {
    if (!isMissingPath(error)) throw error;
    // Other requests may have already replaced the directory after the same deletion.
    if (attachmentDirectory === directory) attachmentDirectory = undefined;
    const replacement = await getMaterializedImageAttachmentDir();
    return materializeInDirectory(replacement, filename, data);
  }
}

// Only a local CLI invocation selects a file. Never call this on paths from Markdown.
export async function attachLocalImage(file: string, home: string): Promise<string> {
  const entry = await fs.stat(file);
  if (!entry.isFile()) throw new Error("Expected a regular image file");
  if (entry.size > MAX_PROVIDER_IMAGE_BYTES) throw new Error("Image attachment exceeds size limit");
  const bytes = await fs.readFile(file);
  const mime = sniffRasterMimeType(bytes);
  if (!mime || !readImageDimensions(bytes))
    throw new Error("Expected a PNG, JPEG, GIF or WebP image");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const dir = await createAttachmentDirectory(home);
  const saved = await materializeInDirectory(
    dir,
    providerImageFileName(digest, getImageExtension(mime)),
    bytes,
  );
  const source = markdownImageSource(saved.path);
  if (!source) throw new Error("Invalid image attachment path");
  return imageParagraph(source).trim();
}

function materializeInDirectory(
  dir: string,
  filename: string,
  data: string | Buffer,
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
  data: string | Buffer,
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
      if (typeof data === "string") {
        // Decode again only for new content, retaining one chunk at a time.
        for await (const bytes of decodeImage(data)) await file.writeFile(bytes);
      } else {
        await file.writeFile(data);
      }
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
  materialize?: (image: {
    data: string;
    mimeType: string | null;
  }) => Promise<MaterializedProviderImage>;
  toolCallId?: string | null;
  imageIndex?: number;
  messageId?: string | null;
}

export function createProviderImageMessageId(
  toolCallId: string | null | undefined,
  imageIndex = 0,
): string | undefined {
  const normalized = nonEmptyString(toolCallId);
  if (!normalized) {
    return undefined;
  }
  return `tool-image:${normalized}:${imageIndex}`;
}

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
  const data = nonEmptyString(image.data) ?? (source && isDataImageSource(source) ? source : null);
  // A saved path may already have been reused by the time this reply is replayed.
  if (!data || !options.materialize) {
    if (!source && !data) return null;
    const resolved = source && !isDataImageSource(source) ? markdownImageSource(source) : null;
    return assistantMessage(
      resolved ? imageParagraph(resolved, image.altText) : OMITTED_PROVIDER_IMAGE_MESSAGE,
    );
  }

  let materialized: MaterializedProviderImage | null = null;
  try {
    materialized = await options.materialize({ data, mimeType: nonEmptyString(image.mimeType) });
  } catch {
    materialized = null;
  }
  const resolved =
    materialized?.path && !isDataImageSource(materialized.path)
      ? markdownImageSource(materialized.path)
      : null;
  return assistantMessage(
    resolved ? imageParagraph(resolved, image.altText) : OMITTED_PROVIDER_IMAGE_MESSAGE,
  );
}

// Keep adjacent image outputs in separate paragraphs when assistant chunks merge.
function imageParagraph(source: string, alt?: string | null): string {
  const altText = escapeMarkdownImageAlt(nonEmptyString(alt) ?? "Image");
  return `\n\n![${altText}](${escapeMarkdownImageSource(source)})\n\n`;
}
