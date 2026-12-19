import type {
  AgentAttachment,
  FirstAgentContext,
  UploadedAudio,
  UploadedFileAttachment,
  UploadedImage,
} from "@getpaseo/protocol/messages";
import { renderPromptAttachmentAsText } from "@getpaseo/protocol/prompt-attachment-text";
import type { Logger } from "pino";
import {
  readUploadedAudioFile,
  readUploadedImageFile,
  writeUploadedImage,
} from "../file-upload/index.js";
import type { AgentPromptContentBlock, AgentPromptInput } from "./agent-sdk-types.js";
import { sniffRasterMimeType } from "./image-dimensions.js";
import { preprocessImages } from "./preprocess-image.js";

export { renderPromptAttachmentAsText };

export interface ResolvedAgentPrompt {
  prompt: AgentPromptInput;
  /**
   * Timeline metadata for uploaded images and audio files. An audio entry has an `audio/*`
   * MIME type; `splitUploadedMedia` separates them when the user message is recorded.
   */
  uploadedImages: UploadedImage[];
  /** The uploaded images and audio the client sent, without the files just saved from inline images. */
  clientUploadedImages: UploadedImage[];
  /** What a queued message saves: inline images as uploaded files, then the sent attachments. */
  attachments: AgentAttachment[];
}

export interface PromptAudio {
  data: string;
  mimeType: string;
  fileName?: string;
}

export function isAudioMimeType(mimeType: string): boolean {
  return mimeType.trim().toLowerCase().startsWith("audio/");
}

/** Separates uploaded audio from uploaded images in the shared upload metadata. */
export function splitUploadedMedia(media: readonly UploadedImage[] | undefined): {
  images: UploadedImage[];
  audio: UploadedAudio[];
} {
  const images: UploadedImage[] = [];
  const audio: UploadedAudio[] = [];
  for (const entry of media ?? []) {
    (isAudioMimeType(entry.mimeType) ? audio : images).push(entry);
  }
  return { images, audio };
}

export function promptHasAudio(prompt: AgentPromptInput): boolean {
  return Array.isArray(prompt) && prompt.some((block) => block.type === "audio");
}

export const AUDIO_INPUT_NOT_ACCEPTED_MESSAGE =
  "The selected model does not accept audio. Remove the audio attachment or switch to a model that accepts audio.";

/**
 * For providers that cannot send audio. The agent manager refuses an audio prompt before it
 * reaches them; this keeps a direct caller from having it rendered as text or dropped.
 */
export function refuseAudioBlock(): never {
  throw new Error(AUDIO_INPUT_NOT_ACCEPTED_MESSAGE);
}

export function buildAgentPrompt(
  text: string,
  images?: Array<{ data: string; mimeType: string }>,
  attachments?: AgentAttachment[],
  audio?: PromptAudio[],
): AgentPromptInput {
  const normalized = text.trim();
  const hasImages = (images?.length ?? 0) > 0;
  const hasAudio = (audio?.length ?? 0) > 0;
  const hasAttachments = (attachments?.length ?? 0) > 0;
  if (!hasImages && !hasAudio && !hasAttachments) {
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
  for (const clip of audio ?? []) {
    blocks.push({
      type: "audio",
      data: clip.data,
      mimeType: clip.mimeType,
      ...(clip.fileName ? { fileName: clip.fileName } : {}),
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

function isUploadedAudioAttachment(
  attachment: AgentAttachment,
): attachment is UploadedFileAttachment & { role: "audio" } {
  return attachment.type === "uploaded_file" && attachment.role === "audio";
}

async function resolveUploadedAudio(input: {
  paseoHome: string;
  attachment: UploadedFileAttachment & { role: "audio" };
}): Promise<{ clip: PromptAudio; metadata: UploadedAudio }> {
  const { attachment } = input;
  if (!isAudioMimeType(attachment.mimeType)) {
    throw new Error(`${attachment.fileName} is not an audio file (${attachment.mimeType}).`);
  }
  const metadata: UploadedAudio = {
    id: attachment.id,
    fileName: attachment.fileName,
    mimeType: attachment.mimeType,
    size: attachment.size,
    path: attachment.path,
  };
  const file = await readUploadedAudioFile({
    paseoHome: input.paseoHome,
    uploadedAudio: metadata,
  });
  return {
    clip: {
      data: file.bytes.toString("base64"),
      mimeType: attachment.mimeType,
      fileName: attachment.fileName,
    },
    metadata: { ...metadata, size: file.size, path: file.resolvedPath },
  };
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
  const uploadedAudioAttachments: Array<UploadedFileAttachment & { role: "audio" }> = [];
  const remainingAttachments: AgentAttachment[] = [];
  for (const attachment of attachments) {
    if (isUploadedImageAttachment(attachment)) {
      uploadedImageAttachments.push(attachment);
    } else if (isUploadedAudioAttachment(attachment)) {
      uploadedAudioAttachments.push(attachment);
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

  const audio: PromptAudio[] = [];
  const uploadedAudio: UploadedAudio[] = [];
  if (uploadedAudioAttachments.length > 0) {
    if (!input.paseoHome) {
      throw new Error("paseoHome is required to resolve uploaded audio attachments.");
    }
    for (const attachment of uploadedAudioAttachments) {
      const resolved = await resolveUploadedAudio({ paseoHome: input.paseoHome, attachment });
      audio.push(resolved.clip);
      uploadedAudio.push(resolved.metadata);
    }
  }

  const processedImages =
    uploadedPayloads.length > 0
      ? ((await preprocessImages({ images: uploadedPayloads, logger: input.logger })) ?? [])
      : [];

  const savedInlineImageIds = new Set(savedInlineImages.map((image) => image.id));
  const uploadedMedia = [...uploadedImages, ...uploadedAudio];
  return {
    prompt: buildAgentPrompt(input.text, processedImages, remainingAttachments, audio),
    uploadedImages: uploadedMedia,
    clientUploadedImages: uploadedMedia.filter((image) => !savedInlineImageIds.has(image.id)),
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
