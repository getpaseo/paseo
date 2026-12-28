import type {
  AgentAttachment,
  FirstAgentContext,
  UploadedFileAttachment,
  UploadedImage,
} from "@getpaseo/protocol/messages";
import { renderPromptAttachmentAsText } from "@getpaseo/protocol/prompt-attachment-text";
import type { Logger } from "pino";
import {
  MAX_UPLOADED_IMAGE_BYTES,
  readUploadedImageFile,
  writeUploadedImage,
} from "../file-upload/index.js";
import type { AgentPromptContentBlock, AgentPromptInput } from "./agent-sdk-types.js";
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

export function buildAgentPrompt(
  text: string,
  images?: Array<{ data: string; mimeType: string }>,
  attachments?: AgentAttachment[],
): AgentPromptInput {
  const normalized = text.trim();
  const hasImages = (images?.length ?? 0) > 0;
  const hasAttachments = (attachments?.length ?? 0) > 0;
  if (!hasImages && !hasAttachments) {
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
  return blocks;
}

function isUploadedImageAttachment(
  attachment: AgentAttachment,
): attachment is UploadedFileAttachment & { role: "image" } {
  return attachment.type === "uploaded_file" && attachment.role === "image";
}

function inlineImagePayload(image: { data: string; mimeType: string }) {
  const bytes = Buffer.from(image.data, "base64");
  if (bytes.byteLength > MAX_UPLOADED_IMAGE_BYTES) {
    throw new Error(
      `Uploaded image exceeds the ${MAX_UPLOADED_IMAGE_BYTES} byte limit (${bytes.byteLength} bytes).`,
    );
  }
  return { data: bytes.toString("base64"), mimeType: sniffRasterMimeType(bytes) ?? image.mimeType };
}

/**
 * A send stores inline images for history. A receipt lookup needs only the same normalized prompt.
 */
export async function resolveAgentPrompt(input: {
  paseoHome?: string;
  inlineImageMode?: "save" | "fingerprint";
  text: string;
  images?: Array<{ data: string; mimeType: string }>;
  attachments?: AgentAttachment[];
  logger?: Logger;
}): Promise<ResolvedAgentPrompt> {
  const inlineImages = input.inlineImageMode === "fingerprint" ? [] : (input.images ?? []);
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

  const uploadedPayloads =
    input.inlineImageMode === "fingerprint" ? (input.images ?? []).map(inlineImagePayload) : [];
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

  const savedInlineImageIds = new Set(savedInlineImages.map((image) => image.id));
  return {
    prompt: buildAgentPrompt(input.text, processedImages, remainingAttachments),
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
