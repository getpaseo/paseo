import type {
  AgentAttachment,
  FirstAgentContext,
  UploadedFileAttachment,
  UploadedImage,
} from "@getpaseo/protocol/messages";
import { renderPromptAttachmentAsText } from "@getpaseo/protocol/prompt-attachment-text";
import type { Logger } from "pino";
import { readUploadedImageFile, writeUploadedImage } from "../file-upload/index.js";
import type {
  AgentPromptContentBlock,
  AgentPromptInput,
  ImagePathsAttachment,
} from "./agent-sdk-types.js";
import { sniffRasterMimeType } from "./image-dimensions.js";
import { preprocessImages } from "./preprocess-image.js";

export { renderPromptAttachmentAsText };

export interface ResolvedAgentPrompt {
  prompt: AgentPromptInput;
  uploadedImages: UploadedImage[];
  /** The uploaded images the client sent, without the files just saved from inline images. */
  clientUploadedImages: UploadedImage[];
  /** What a queued message saves: inline images as uploaded files, then the sent attachments. */
  attachments: AgentAttachment[];
}

const IMAGE_PATHS_TAG_OPEN = "<paseo-image-paths>";
const IMAGE_PATHS_TAG_CLOSE = "</paseo-image-paths>";
const IMAGE_PATHS_BLOCK_SOURCE =
  "<paseo-image-paths>\\r?\\nOriginal image paths \\(in order\\):(?:\\r?\\n\\d+\\. [^\\r\\n]+)+\\r?\\n</paseo-image-paths>";
const IMAGE_PATHS_BLOCK_RE = new RegExp(IMAGE_PATHS_BLOCK_SOURCE);
const IMAGE_PATHS_STRIP_RE = new RegExp(
  `((?:\\r?\\n)*)${IMAGE_PATHS_BLOCK_SOURCE}((?:\\r?\\n)*)`,
  "g",
);

function formatSafeImagePath(filePath: string): string {
  // Keep normal POSIX and Windows paths (including spaces and single backslashes) verbatim.
  // Escape only if the path contains a line break or the closing tag delimiter.
  if (/\r|\n/.test(filePath) || filePath.includes(IMAGE_PATHS_TAG_CLOSE)) {
    return JSON.stringify(filePath);
  }
  return filePath;
}

export function createImagePathsAttachment(
  uploadedImages: readonly UploadedImage[],
): ImagePathsAttachment | null {
  if (uploadedImages.length === 0) {
    return null;
  }
  const lines = uploadedImages.map(
    (image, index) => `${index + 1}. ${formatSafeImagePath(image.path)}`,
  );
  return {
    type: "text",
    mimeType: "text/plain",
    contextKind: "image_paths",
    text: [
      IMAGE_PATHS_TAG_OPEN,
      "Original image paths (in order):",
      ...lines,
      IMAGE_PATHS_TAG_CLOSE,
    ].join("\n"),
  };
}

export function isImagePathsAttachment(
  block: AgentPromptContentBlock,
): block is ImagePathsAttachment {
  return block.type === "text" && "contextKind" in block && block.contextKind === "image_paths";
}

export function hasImagePathsAttachment(prompt: AgentPromptInput): boolean {
  if (typeof prompt === "string") {
    return IMAGE_PATHS_BLOCK_RE.test(prompt);
  }
  return prompt.some(
    (block) =>
      isImagePathsAttachment(block) ||
      (block.type === "text" && IMAGE_PATHS_BLOCK_RE.test(block.text)),
  );
}

export function stripImagePathsAttachment(prompt: AgentPromptInput): AgentPromptInput {
  if (typeof prompt === "string") {
    return prompt;
  }
  return prompt.filter((block) => !isImagePathsAttachment(block));
}

export function stripImagePathsTag(text: string): string {
  if (!text.includes(IMAGE_PATHS_TAG_OPEN)) {
    return text;
  }
  return text.replace(
    IMAGE_PATHS_STRIP_RE,
    (match, before: string, after: string, offset: number, source: string) => {
      const hasContentBefore = offset > 0;
      const hasContentAfter = offset + match.length < source.length;
      if (hasContentBefore && hasContentAfter) {
        return before || after;
      }
      return "";
    },
  );
}

export function buildAgentPrompt(
  text: string,
  images?: Array<{ data: string; mimeType: string }>,
  attachments?: AgentAttachment[],
  imagePathsAttachment?: ImagePathsAttachment | null,
): AgentPromptInput {
  const normalized = text.trim();
  const hasImages = (images?.length ?? 0) > 0;
  const hasAttachments = (attachments?.length ?? 0) > 0;
  if (!hasImages && !hasAttachments && !imagePathsAttachment) {
    return normalized;
  }

  const chatHistoryAttachments: AgentAttachment[] = [];
  const otherAttachments: AgentAttachment[] = [];
  for (const attachment of attachments ?? []) {
    if (attachment.type === "text" && attachment.contextKind === "chat_history") {
      chatHistoryAttachments.push(attachment);
    } else {
      otherAttachments.push(attachment);
    }
  }

  const blocks: AgentPromptContentBlock[] = [...chatHistoryAttachments];
  if (normalized.length > 0) {
    blocks.push({ type: "text", text: normalized });
  }
  for (const image of images ?? []) {
    blocks.push({
      type: "image",
      data: image.data,
      mimeType: image.mimeType,
    });
  }
  blocks.push(...otherAttachments);
  if (imagePathsAttachment) {
    blocks.push(imagePathsAttachment);
  }
  return blocks;
}

function isUploadedImageAttachment(
  attachment: AgentAttachment,
): attachment is UploadedFileAttachment & { role: "image" } {
  return attachment.type === "uploaded_file" && attachment.role === "image";
}

/**
 * Inline images are saved as uploaded files, so history records name a file instead of its bytes.
 */
export async function resolveAgentPrompt(input: {
  paseoHome?: string;
  text: string;
  images?: Array<{ data: string; mimeType: string }>;
  attachments?: AgentAttachment[];
  logger?: Logger;
}): Promise<ResolvedAgentPrompt> {
  const inlineImages = input.images ?? [];
  if (inlineImages.length > 0 && !input.paseoHome) {
    throw new Error("paseoHome is required to save inline images.");
  }
  const savedInlineImages = await Promise.all(
    inlineImages.map((image) =>
      writeUploadedImage({ paseoHome: input.paseoHome as string, ...image }),
    ),
  );
  const attachments = [...savedInlineImages, ...(input.attachments ?? [])];
  const uploadedImages: UploadedImage[] = [];
  const uploadedImageAttachments: Array<UploadedFileAttachment & { role: "image" }> = [];
  const remainingAttachments: AgentAttachment[] = [];
  for (const attachment of attachments) {
    if (isUploadedImageAttachment(attachment)) {
      uploadedImageAttachments.push(attachment);
    } else {
      remainingAttachments.push(attachment);
    }
  }

  const uploadedPayloads: Array<{ data: string; mimeType: string }> = [];
  if (uploadedImageAttachments.length > 0) {
    if (!input.paseoHome) {
      throw new Error("paseoHome is required to resolve uploaded image attachments.");
    }
    for (const attachment of uploadedImageAttachments) {
      const uploadedImage: UploadedImage = {
        id: attachment.id,
        fileName: attachment.fileName,
        mimeType: attachment.mimeType,
        size: attachment.size,
        path: attachment.path,
      };
      const file = await readUploadedImageFile({
        paseoHome: input.paseoHome,
        uploadedImage,
      });
      const storedMimeType = sniffRasterMimeType(file.bytes) ?? attachment.mimeType;
      uploadedPayloads.push({
        data: file.bytes.toString("base64"),
        mimeType: storedMimeType,
      });
      uploadedImages.push({
        ...uploadedImage,
        mimeType: storedMimeType,
        size: file.size,
        path: file.resolvedPath,
      });
    }
  }

  const processedImages =
    uploadedPayloads.length > 0
      ? ((await preprocessImages({ images: uploadedPayloads, logger: input.logger })) ?? [])
      : [];

  const imagePathsAttachment = createImagePathsAttachment(uploadedImages);
  const savedInlineImageIds = new Set(savedInlineImages.map((image) => image.id));
  return {
    prompt: buildAgentPrompt(
      input.text,
      processedImages,
      remainingAttachments,
      imagePathsAttachment,
    ),
    uploadedImages,
    clientUploadedImages: uploadedImages.filter((image) => !savedInlineImageIds.has(image.id)),
    attachments,
  };
}

export type WorkspaceNamingContext = FirstAgentContext & { imageCount?: number };

export function buildAgentBranchNameSeed(
  firstAgentContext:
    | { prompt?: string; imageCount?: number; attachments?: readonly AgentAttachment[] }
    | undefined,
): string | undefined {
  if (!firstAgentContext) {
    return undefined;
  }
  const parts: string[] = [];
  const prompt = firstAgentContext.prompt?.trim();
  if (prompt) {
    parts.push(["<user-prompt>", prompt, "</user-prompt>"].join("\n"));
  }
  const renderedAttachments: string[] = [];
  const { imageCount } = firstAgentContext;
  if (imageCount) {
    renderedAttachments.push(
      imageCount === 1 ? "1 image attachment" : String(imageCount) + " image attachments",
    );
  }
  for (const attachment of firstAgentContext.attachments ?? []) {
    const rendered = renderPromptAttachmentAsText(attachment).trim();
    if (rendered) {
      renderedAttachments.push(rendered);
    }
  }
  if (renderedAttachments.length > 0) {
    parts.push(["<attachments>", renderedAttachments.join("\n\n"), "</attachments>"].join("\n"));
  }
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}
